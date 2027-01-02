import { create } from 'zustand'
import {
  CONTEXT_BREAKDOWN_STATUS_KEY,
  GENERATION_TIMING_STATUS_KEY,
  GOAL_CONTINUE_CUSTOM_TYPE,
  GOAL_STATUS_KEY,
  isSideSessionKey,
  MAX_SIDE_CHAT_REFERENCES,
  MAX_TTFT_MS,
  mintSideDraftKey,
  SIDE_CHAT_TURN_META_ENTRY_TYPE,
  SIDE_DRAFT_PREFIX,
  SUBAGENT_EDITOR_CANCEL_STATUS_KEY,
  TASK_MODE_STATUS_KEY
} from '@shared/types'
import { isAgentMode } from '@shared/task-mode-state'
import type {
  AgentMessage,
  AgentMode,
  AppInfo,
  AppLanguage,
  AppSettings,
  ClearedRuntimeQueue,
  ContextBreakdown,
  ExtensionUiRequest,
  ExtensionUiResponse,
  ForkTarget,
  GitCommitResult,
  GitPullRequestReading,
  GitSessionPullRequestReading,
  GitStatus,
  InspectorRequest,
  ModelInfo,
  PiCommand,
  PiEvent,
  PiState,
  RuntimeEnsureOptions,
  RuntimeQueueEvent,
  RuntimeStatus,
  SessionHydrationResult,
  SessionListDelta,
  SessionMeta,
  SessionSearchHit,
  SessionStats,
  SettingsPatchBaseline,
  SideChatReference,
  Workspace
} from '@shared/types'
import type { ProviderProfile, SaveProviderInput } from '@shared/providers'
import { modelsFromProfiles, resolveSavedModel, selectableModels } from '@shared/provider-models'
import type { SessionNotice } from '../lib/session-indicator'
import { withTimeout } from '../lib/with-timeout'
import { loadSessionNotices, saveSessionNotices } from '../lib/session-notices'
import {
  createdPullRequestFromTool,
  mergeCreatedPullRequests,
  createdPullRequestsInItems,
  loadCreatedPullRequests,
  pullRequestNewsFromTool,
  saveCreatedPullRequests
} from '../lib/created-pull-requests'
import type { CreatedPullRequest } from '../lib/created-pull-requests'
import {
  composerDraftAcceptsPrediction,
  type PromptPrediction
} from '../lib/prompt-prediction'
import {
  applyEventBatch,
  applyEvent,
  changedThreadItemsFrom,
  clearOpeningPrompt,
  clearPendingPrompts,
  clearStagedSideTurnRefs,
  findTool,
  itemsFromMessages,
  lastAssistantText,
  markAborted,
  markTruncatedToolOutputs,
  mergeHydratedItems,
  migrateStagedSideTurnRefs,
  nextId,
  nextOrder,
  patchTool,
  stageSideTurnRefs,
  textOf,
  transcriptOf,
  type AssistantItem,
  type ThreadItem,
  type ToolItem,
  type UserItem,
  withBashOutput
} from '../lib/thread'
import {
  dispatchOpenSideChat,
  normalizeSideReference,
  sameSideReferenceTarget,
  type SideChatReferenceInput
} from '../lib/side-chat-context'
import { basename, samePath } from '../lib/path'
import { placeForWorkspace, readReloadPlace } from '../lib/reload-place'
import { pullRequestKeyOf, sessionPullRequestKey } from '../lib/pull-request'
import {
  activeConversationTitle,
  conversationRows,
  listPendingUiSessions,
  sessionByFile,
  updateThreadSessionName,
  type PendingUiSession
} from '../lib/live-sessions'
import { stripAnsi } from '../lib/ansi'
import { applySessionDelta } from '../lib/session-delta'
import { sessionMarkdown } from '../lib/session-markdown'
import { accentInk, contrastRatio } from '../lib/accent-ink'
import { trayConversations } from '../lib/tray-conversations'
import { translate } from '../lib/i18n'
import { errorText, errorTextOr } from '../lib/ipc-error'
import { collectProjects, type Project } from '../lib/projects'
import { APP_COMMANDS, normalizeAppCommandInput } from '../lib/app-commands'
import { COMPACTION_EXTENSION_MANAGED_MESSAGE, compactionOwnedByExtension, describeCompactionFailure } from '../lib/compaction-error'
import { isMcpOrSkillChatter } from '../lib/extension-notices'
import { SWARM_STATUS_KEY } from '../lib/swarm'
import { needsSessionHydration, scopeEvent, scopeStatus } from '../lib/session-scope'
import { liveRunActivityOf, reviveSettledRun } from '../lib/run-revival'
import { clearScrollMemory, migrateScrollMemory, rememberScrollPosition, scrollKeyOf } from '../lib/scroll-memory'
import { beginStream, finishStream, rekeyStreamState, resetStreamState } from '../lib/stream-events'
import { estimateContextBreakdown, parseRequestContextBreakdown } from '../lib/context-reading'
import { recordModelUse } from '../lib/model-recency'
import { clearViewState, migrateViewState } from '../lib/view-state'
import { rememberRestoreReveal } from '../lib/sidebar-reveal'
import {
  forgetSessionTiming,
  migrateSessionTiming,
  monotonicNow,
  recordGenerationWindow,
  recordModelDuration,
  recordRoundDuration,
  recordRunDuration,
  recordToolDuration,
  recordTtftDuration,
  syncSharedSessionTiming
} from '../lib/session-timing'
import { runOutputSince } from '../lib/session-metrics'
import {
  forgetRunStart,
  migrateRunStart,
  rememberRunStart,
  withRememberedRunStart
} from '../lib/run-clock'
import { conversationStarted, nextWorktreeBranch } from '../lib/worktree-name'
import {
  composerDraftAfterSend,
  clearedPromotedDraftSnapshot,
  composerDraftHasContent,
  draftBelongsToProject,
  forgetLastDraftKey,
  loadComposerDrafts,
  promotedDraftSnapshot,
  pruneComposerDrafts,
  saveComposerDrafts
} from '../lib/composer-drafts'
import type { ComposerDraft, ComposerDraftUse, ComposerImageOptions, DraftSaveResult } from '../lib/composer-drafts'
import { FONT_STACK_PROPERTIES, uiFontStack } from '../lib/ui-font'
import { setForcedReducedMotion } from '../lib/motion'

export { listPendingUiSessions, type PendingUiSession }
export type {
  ComposerDraft,
  ComposerDraftCommand,
  ComposerDraftImage,
  ComposerDraftUse,
  ComposerImageOptions
} from '../lib/composer-drafts'
export type { ComposerDraftFile } from '../lib/composer-files'

export type QueueKind = 'steer' | 'followUp'

export type CwdWaitState = Omit<RuntimeQueueEvent, 'ownerId' | 'queued'>

/** A status line published by an extension through `setStatus`. */
export interface UiStatusEntry {
  key: string
  text: string
}

/** A block of text published by an extension through `setWidget`. */
export interface UiWidgetEntry {
  key: string
  lines: string[]
  placement: 'aboveEditor' | 'belowEditor'
}

/**
 * A conversation-search hit the reader asked to be taken to.
 *
 * The thread owns the DOM, so the request travels through the store: the
 * sidebar sets it, the thread scrolls to the message and clears it again.
 */
export interface PendingJump {
  file: string
  role: SessionSearchHit['role']
  snippet: string
  query: string
  seq: number
}

/**
 * What the run is doing, derived from the events that actually arrived.
 *
 * The statuses are exported from a single rule: a blocking dialog the agent
 * is waiting on wins, then a retry, then any running tool, then text that is
 * actually streaming, then the model itself. Pi allows parallel tool calls,
 * so this is not "the current tool".
 *
 * Every one of these is reachable from real traffic; none is a UI timer.
 * `queued` is the window between the client handing Pi a prompt and Pi
 * opening the run, `generating` means assistant deltas are arriving, and
 * `waiting_approval` means the agent is blocked on an extension dialog.
 */
export type RunPhase =
  | 'idle'
  | 'queued'
  | 'working'
  | 'generating'
  | 'tool_running'
  | 'waiting_approval'
  | 'retrying'
  | 'aborting'

export interface RunState {
  phase: RunPhase
  /** Active context compaction, which can run outside an assistant turn. */
  compaction?: { reason: string; startedAt: number; startedMonotonicAt: number }
  /** Client-minted id of the run, set on `agent_start`. */
  runId?: string
  /**
   * The run was already in flight when this window met it.
   *
   * A renderer reload leaves Pi working in the main process, and the store
   * that timed that run is gone: the first event afterwards reopens a run that
   * has no id and (unless `sessionStorage` remembers it) no start clock. It is
   * the same run, not a prompt about to open one, so `agent_start` must not
   * mint a second id and a fresh clock for it. Never persisted; it describes
   * this document's view of the run.
   */
  attached?: boolean
  /**
   * A send that Pi has not echoed yet — the window between the reader
   * pressing send and the prompt's `message_start` (on a cold start, the whole
   * boot). No turn owns this run yet, so the transcript must not paint the
   * previous answer as its live tail. Cleared by the prompt's own start.
   */
  awaitingPrompt?: boolean
  /** Client-minted id of the current turn, set on `turn_start`. */
  turnId?: string
  /** Number of turns the current run has gone through. */
  turns: number
  /** Number of turns in the active Goal Mode round, or undefined before a continuation. */
  roundTurns?: number
  /** When the run started, for the elapsed counter. */
  startedAt?: number
  /** Monotonic start time for duration calculations. */
  startedMonotonicAt?: number
  /**
   * Provider request start to first visible text, in milliseconds.
   *
   * Prefer the sample Pi's process published (`extension`): it is measured
   * beside the wire. The renderer's own reading (`renderer`, from `turn_start`
   * to the first text delta) is the fallback for a process that never sent
   * one; it is replaced when the source sample arrives and persisted at settle
   * if it is still the only reading.
   */
  ttftMs?: number
  ttftSource?: 'extension' | 'renderer'
  /** First content token of the current model request, observed by the client. */
  firstTokenAt?: number
  lastTokenAt?: number
  /** Monotonic start of the answer's current generation window. */
  messageGenerationStartedAt?: number
  /**
   * Summed completed generation blocks in this run.
   *
   * A tool-heavy run streams in several answers separated by tool execution;
   * one window across the whole run would count the tool time as model time
   * and make TPS look far slower than the model actually was.
   */
  generationMs?: number
  /** Generation time before the current assistant message began. */
  messageGenerationBaseMs?: number
  /** Monotonic client clock for the current provider response. */
  modelTurnStartedAt?: number
  /** Wall-clock duration of the finished run, once it settled. */
  durationMs?: number
  /** True once the run finished on purpose (completed or aborted). */
  settled: boolean
  /** True when the run hit an extension or retry error before settling. */
  hadError?: boolean
  /** How the run ended, when it settled. `failed` means the last answer ended in error. */
  outcome?: 'completed' | 'aborted' | 'failed'
}

const IDLE_RUN: RunState = { phase: 'idle', turns: 0, settled: true }

export interface RetryState {
  attempt: number
  maxAttempts: number
  delayMs: number
  retryAt: number
  errorMessage?: string
}

/** One conversation's transcript and run, kept even when it is not on screen. */
export interface SessionThread {
  items: ThreadItem[]
  /** The transcript has its history, even if live events arrived before the read. */
  historyLoaded?: boolean
  /** The visible transcript is a bounded tail, not the complete session history. */
  historyTruncated?: boolean
  run: RunState
  isStreaming: boolean
  transport: 'connected' | 'disconnected'
  uiRequest?: ExtensionUiRequest
  /** FIFO blocking extension dialogs for this conversation (`uiRequest === uiRequests[0]`). */
  uiRequests: ExtensionUiRequest[]
  /** Stable client identity preserved across draft -> file promotion (`rekeyThread`), fresh on fork. */
  clientKey: string
  /** Set while queued behind another session holding an overlapping working directory. */
  cwdWait?: CwdWaitState | null
  uiStatuses: UiStatusEntry[]
  uiWidgets: UiWidgetEntry[]
  uiTitle?: string
  queue: { steering: string[]; followUp: string[] }
  retry?: RetryState
  piState?: PiState
  stats?: SessionStats
  contextBreakdown?: ContextBreakdown
  error?: string
  status: RuntimeStatus
  forkTargets: ForkTarget[]
  /** This conversation can still return to the branch hidden by its last edit. */
  rewindUndo?: true
  agentMode: AgentMode
  /** Live mode and goal status outrank a read of the same conversation from disk. */
  hasLiveTaskMode?: boolean
  models: ModelInfo[]
  thinkingLevels: string[]
  commands: PiCommand[]
  version: number
  /** Monotonic counter bumped when a user prompt or inline command is submitted in this conversation. */
  submitSeq?: number
  /**
   * What the last background run left behind: a failure, or an answer the
   * reader has not seen yet. It is cleared when the conversation is opened,
   * so it only ever marks the rows that are not on screen.
   */
  notice?: SessionNotice
}

const THREAD_KEYS = [
  'items',
  'historyLoaded',
  'historyTruncated',
  'run',
  'isStreaming',
  'transport',
  'uiRequest',
  'uiRequests',
  'clientKey',
  'cwdWait',
  'uiStatuses',
  'uiWidgets',
  'uiTitle',
  'queue',
  'retry',
  'piState',
  'stats',
  'contextBreakdown',
  'error',
  'status',
  'forkTargets',
  'rewindUndo',
  'agentMode',
  'hasLiveTaskMode',
  'models',
  'thinkingLevels',
  'commands',
  'submitSeq',
  'notice'
] as const

function mintClientKey(): string {
  return nextId('client')
}

function emptyThread(
  cwd?: string,
  agentMode: AgentMode = 'default',
  historyLoaded = false
): SessionThread {
  return {
    items: [],
    historyLoaded,
    historyTruncated: false,
    run: IDLE_RUN,
    isStreaming: false,
    transport: 'connected',
    uiRequests: [],
    clientKey: mintClientKey(),
    uiStatuses: [],
    uiWidgets: [],
    queue: { steering: [], followUp: [] },
    status: { phase: 'ready', cwd },
    forkTargets: [],
    agentMode,
    models: [],
    thinkingLevels: [],
    commands: APP_COMMANDS,
    submitSeq: 0,
    version: 0
  }
}

/**
 * The mode a draft shows before Pi boots: the same Plan Mode the runtime seeds for a
 * session it has never written. Pi's `pi-desktop-mode` status stays the authority —
 * this only stops a brand-new chat from claiming Default while the process starts.
 */
function draftMode(settings: AppSettings): AgentMode {
  return settings.defaultPlanMode === true ? 'plan' : 'default'
}

export function draftKeyOf(state: { activeSessionFile?: string; draftId?: string }): string {
  return state.activeSessionFile || state.draftId || ''
}

function viewKeyOf(state: { activeSessionFile?: string; draftId?: string }): string {
  return draftKeyOf(state)
}

export interface SideModelOverride {
  provider: string
  id: string
  spec: string
}

export type SideToMainHandoffMode = 'draft-append' | 'draft-replace' | 'queue-followup'
export type SideToMainHandoffResult = 'inserted' | 'queued' | 'noop'

export interface SendSidePromptOptions {
  sideSessionKey?: string
  references?: SideChatReference[]
  images?: { data: string; mimeType: string }[]
  kind?: QueueKind
  image?: ComposerImageOptions
}

export interface SendSidePromptObjectInput extends SendSidePromptOptions {
  text: string
}

/** Resolve any thread alias (e.g. a promoted draft key) to its canonical key. */
export function resolveThreadKey(key: string): string {
  return threadKey(key)
}

function isSideKeyInState(
  key: string | undefined,
  state?: Pick<AppStore, 'sideParentByKey'>
): boolean {
  if (!key) return false
  const canonical = threadKey(key)
  if (isSideSessionKey(key) || isSideSessionKey(canonical)) return true
  if (!state) return false
  return key in state.sideParentByKey || canonical in state.sideParentByKey
}

/**
 * The model a conversation runs on, supporting both Main and Side Chat sessions.
 *
 * A live process's choice wins. For a cold Side Chat, an explicit Side override
 * wins next, followed by the parent Main conversation's effective model, and
 * finally the app default. A cold Main session reads its own persisted model.
 */
export function resolveEffectiveSessionModel(
  state: Pick<
    AppStore,
    | 'activeSessionFile'
    | 'draftId'
    | 'threads'
    | 'sessions'
    | 'piState'
    | 'settings'
    | 'sideParentByKey'
    | 'sideModelOverrides'
  >,
  sessionKey: string | undefined,
  models: ModelInfo[]
): ModelInfo | undefined {
  const rawKey = sessionKey?.trim() || viewKeyOf(state)
  const key = rawKey ? threadKey(rawKey) : ''
  const isSide = isSideKeyInState(key, state)
  if (isSide) {
    const sideLive = key ? state.threads[key]?.piState?.model : undefined
    if (sideLive?.id && sideLive.provider) return sideLive
    const override = state.sideModelOverrides[key] ?? (rawKey ? state.sideModelOverrides[rawKey] : undefined)
    if (override) {
      return (
        resolveSavedModel(override.spec, override.provider, models) ?? {
          id: override.id,
          name: override.id,
          api: '',
          provider: override.provider,
          reasoning: false,
          input: ['text'],
          contextWindow: 0,
          maxTokens: 0
        }
      )
    }
    const parentRaw =
      state.sideParentByKey[key] ??
      (rawKey ? state.sideParentByKey[rawKey] : undefined) ??
      viewKeyOf(state)
    const parentKey = parentRaw ? threadKey(parentRaw) : ''
    if (parentKey && !isSideKeyInState(parentKey, state)) {
      return resolveEffectiveSessionModel(state, parentKey, models)
    }
    return resolveSavedModel(state.settings.model, state.settings.provider, models)
  }

  const viewCanonical = viewKeyOf(state) ? threadKey(viewKeyOf(state)) : ''
  const threadLive = key ? state.threads[key]?.piState?.model : undefined
  const live = threadLive ?? (!key || key === viewCanonical ? state.piState?.model : undefined)
  if (live?.id && live.provider) return live
  const persistedFile = key && !key.startsWith('draft:') ? key : state.activeSessionFile
  const spec = persistedFile
    ? sessionByFile(state.sessions, persistedFile)?.model
    : undefined
  return resolveSavedModel(spec ?? state.settings.model, state.settings.provider, models)
}

/**
 * The reasoning effort a conversation runs on, supporting both Main and Side Chat.
 */
export function resolveEffectiveThinkingLevel(
  state: Pick<
    AppStore,
    | 'activeSessionFile'
    | 'draftId'
    | 'threads'
    | 'piState'
    | 'settings'
    | 'sideParentByKey'
    | 'sideThinkingOverrides'
  >,
  sessionKey: string | undefined
): string | undefined {
  const rawKey = sessionKey?.trim() || viewKeyOf(state)
  const key = rawKey ? threadKey(rawKey) : ''
  const isSide = isSideKeyInState(key, state)
  if (isSide) {
    const sideLive = key ? state.threads[key]?.piState?.thinkingLevel : undefined
    if (sideLive) return sideLive
    const override =
      state.sideThinkingOverrides[key] ?? (rawKey ? state.sideThinkingOverrides[rawKey] : undefined)
    if (override) return override
    const parentRaw =
      state.sideParentByKey[key] ??
      (rawKey ? state.sideParentByKey[rawKey] : undefined) ??
      viewKeyOf(state)
    const parentKey = parentRaw ? threadKey(parentRaw) : ''
    if (parentKey && !isSideKeyInState(parentKey, state)) {
      return resolveEffectiveThinkingLevel(state, parentKey)
    }
    return state.settings.thinkingLevel
  }

  const viewCanonical = viewKeyOf(state) ? threadKey(viewKeyOf(state)) : ''
  const threadLive = key ? state.threads[key]?.piState?.thinkingLevel : undefined
  const live = threadLive ?? (!key || key === viewCanonical ? state.piState?.thinkingLevel : undefined)
  return live || state.settings.thinkingLevel
}

/**
 * The model the active conversation runs on.
 *
 * The live process's choice wins. A cold conversation reads its own persisted
 * model — Pi records every `model_change` in the session file and the sessions
 * list carries the last one — so a conversation keeps the model it last used
 * instead of following whatever the app default currently is. A draft has no
 * model of its own yet and shows the app default.
 */
function currentConversationModel(
  state: {
    activeSessionFile?: string
    sessions: SessionMeta[]
    piState?: { model?: ModelInfo }
    settings: { model?: string; provider?: string }
  },
  models: ModelInfo[]
): ModelInfo | undefined {
  const live = state.piState?.model
  if (live?.id && live.provider) return live
  const key = state.activeSessionFile
  const spec = key ? sessionByFile(state.sessions, key)?.model : undefined
  return resolveSavedModel(spec ?? state.settings.model, state.settings.provider, models)
}

/** Record a conversation's model choice in the sessions list immediately, so
 * the picker keeps showing it before the watcher re-reads the session file. */
function rememberSessionModel(
  set: (partial: Partial<AppStore> | ((state: AppStore) => Partial<AppStore>)) => void,
  key: string,
  spec: string
): void {
  set((state) => ({
    sessions: state.sessions.map((entry) =>
      entry.file === key && entry.model !== spec ? { ...entry, model: spec } : entry
    )
  }))
}

function pinScrollToBottom(sessionKey: string | undefined): void {
  const raw = sessionKey?.trim()
  if (!raw) return
  const snapshot = { top: Number.MAX_SAFE_INTEGER, atBottom: true }
  rememberScrollPosition(scrollKeyOf(raw), snapshot)
  const canonical = threadKey(raw)
  if (canonical && canonical !== raw) {
    rememberScrollPosition(scrollKeyOf(canonical), snapshot)
  }
}

/**
 * True when an installed extension has taken over context compaction.
 *
 * See `compactionOwnedByExtension` in `lib/compaction-error.ts`: the live
 * process's command list says whether a native compact would be vetoed.
 */

function mintDraft(): string {
  const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  return `draft:${id}`
}

function draftWorkspaceKey(workspace: Workspace | undefined): string {
  return workspace?.id ?? 'projectless'
}

interface ComposerSubmission {
  draft: ComposerDraft
  text: string
  kind: QueueKind
  imageOptions?: ComposerImageOptions
  sendImage?: ComposerImageOptions
}

function composerClientKey(state: AppStore, key: string): string {
  return state.threads[key]?.clientKey || key || state.clientKey || '__fallback__'
}

/**
 * The submission in flight for a conversation, wherever it was recorded.
 *
 * A send can be the reason its thread comes into being — the first Side Chat
 * prompt creates one — and the record is written under the identity that
 * existed when the reader pressed send. Reading only the thread's own
 * `clientKey` missed that record the moment the thread appeared, which is how a
 * box kept words whose bubble was already on screen.
 */
function submittingDraftFor(
  state: AppStore,
  key: string
): (ComposerSubmission & { nextDraft?: ComposerDraft }) | undefined {
  const thread = state.threads[key]
  return (thread ? state.submittingDrafts[thread.clientKey] : undefined) ?? state.submittingDrafts[key]
}

// Until acceptance the submitted revision stays recoverable on disk. Show
// the next box only while that exact revision is already in the transcript.
export function editableComposerDraft(state: AppStore, key: string): ComposerDraft | undefined {
  const draft = state.drafts[key]
  if (!draft) return
  const thread = state.threads[key]
  if (!thread?.items.length || thread.run.settled || thread.run.phase === 'aborting') return draft
  const submission = submittingDraftFor(state, key)
  return submission?.draft === draft && submission.nextDraft
    ? submission.nextDraft
    : draft
}

function opensDraft(key: string, thread: SessionThread | undefined, text: string): boolean {
  // A mode change may have already given the empty draft a file name.
  // A cold file awaiting history must never be mistaken for an empty draft.
  if (!thread?.run.settled || thread.items.length || text.startsWith('/') || text.startsWith('!')) return false
  return key.startsWith('draft:') || thread.historyLoaded === true
}

function previewsIdleSend(key: string, thread: SessionThread | undefined, text: string): boolean {
  // Any settled conversation sending a normal prompt puts its bubble on screen
  // and clears the composer right away, even while a cold Pi process boots.
  // A conversation the store has no thread for yet is an empty, settled one:
  // its first prompt is the turn it opens.
  if (thread && !thread.run.settled) return false
  if (text.startsWith('/') || text.startsWith('!')) return false
  if (thread && thread.items.length > 0) return true
  return key.startsWith('draft:') || thread?.historyLoaded === true
}

/**
 * Will the reader's words stand in the transcript the moment they are sent?
 *
 * A prompt that steers a run which is still open is an interjection: the store
 * paints that bubble before Pi answers, because Pi can hold the message for
 * minutes (a settle handler sleeping on a throttle retry, the working-folder
 * gate, a cold process).
 */
function paintsInterjection(thread: SessionThread | undefined, kind: QueueKind): boolean {
  return Boolean(kind === 'steer' && thread && !thread.run.settled)
}

function restoreCancelledPrompts(
  state: AppStore,
  key: string,
  removed: ClearedRuntimeQueue | undefined,
  submission: ComposerSubmission | undefined
): void {
  const steering = [...(removed?.steering ?? [])]
  // Only the reader's own waiting prompts come back: the same queue can hold
  // messages an extension injected (a delegate report written with
  // `sendUserMessage`), and those are not the reader's words to re-edit.
  const followUp = pickClientFollowUps(key, removed?.followUp ?? [], (prompt) =>
    typeof prompt === 'string' ? prompt : prompt.text
  )
  if (submission && state.drafts[threadKey(key)] === submission.draft) {
    // One cancelled prompt already survives in the editor until acceptance.
    const text = normalizeAppCommandInput(submission.text.trim())
    const images = submission.draft.images
    const prompts = submission.kind === 'followUp' ? followUp : steering
    const index = prompts.findLastIndex((prompt) => {
      if (typeof prompt === 'string') return prompt.trim() === text
      return prompt.text.trim() === text && prompt.images.length === images.length &&
        prompt.images.every((image, i) => image.data === images[i].data && image.mimeType === images[i].mimeType)
    })
    if (index >= 0) prompts.splice(index, 1)
  }
  const prompts = [...steering, ...followUp]
  const text = prompts.map((prompt) => (typeof prompt === 'string' ? prompt : prompt.text).trim())
    .filter(Boolean).join('\n')
  if (text) state.insertIntoComposer(text, 'append', key)
  const images = prompts.flatMap((prompt) => typeof prompt === 'string' ? [] : prompt.images)
  if (!images.length) return
  state.updateDraft(key, (draft) => {
    const restored = images.filter((image) => !draft.images.some((existing) =>
      existing.data === image.data && existing.mimeType === image.mimeType
    )).map(({ data, mimeType }) => {
      const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
      const bytes = Math.max(0, Math.floor(data.length * 3 / 4) - padding)
      return { type: 'image' as const, id: nextId('draft-image'), data, mimeType, bytes, name: 'image' }
    })
    return restored.length ? { ...draft, images: [...draft.images, ...restored] } : draft
  })
}

let draftPersistenceWarning: Exclude<DraftSaveResult, 'saved'> | undefined
const DRAFT_SAVE_DEBOUNCE_MS = 350
const cachedLastDraftKeysByStorage = new WeakMap<Storage, Record<string, string>>()
const cachedPromotedDraftsByStorage = new WeakMap<Storage, Record<string, string>>()
let draftSaveTimer: ReturnType<typeof setTimeout> | null = null
let pendingDraftSnapshotWrite: {
  state: AppStore
  drafts: Record<string, ComposerDraft>
  lastDraftKeys: Record<string, string>
  promotedDrafts: Record<string, string>
} | null = null

function cachedDraftStorage(): Storage | undefined {
  try {
    if (typeof localStorage !== 'undefined') return localStorage
    if (typeof window !== 'undefined') return window.localStorage
    return undefined
  } catch {
    return undefined
  }
}

function readCachedLastDraftKeys(): Record<string, string> {
  const storage = cachedDraftStorage()
  if (storage) {
    const cached = cachedLastDraftKeysByStorage.get(storage)
    if (cached) return { ...cached }
  }
  const saved = loadComposerDrafts()
  if (storage) cachedLastDraftKeysByStorage.set(storage, { ...saved.lastDraftKeys })
  return { ...saved.lastDraftKeys }
}

function rememberCachedLastDraftKeys(lastDraftKeys: Record<string, string>): void {
  const storage = cachedDraftStorage()
  if (storage) cachedLastDraftKeysByStorage.set(storage, { ...lastDraftKeys })
}

function readCachedPromotedDrafts(): Record<string, string> {
  const storage = cachedDraftStorage()
  if (storage) {
    const cached = cachedPromotedDraftsByStorage.get(storage)
    if (cached) return { ...cached }
  }
  const saved = loadComposerDrafts()
  const links = { ...(saved.promotedDrafts ?? {}) }
  if (storage) cachedPromotedDraftsByStorage.set(storage, links)
  return links
}

function rememberCachedPromotedDrafts(promotedDrafts: Record<string, string>): void {
  const storage = cachedDraftStorage()
  if (storage) cachedPromotedDraftsByStorage.set(storage, { ...promotedDrafts })
}

function writeDraftSnapshot(
  state: AppStore,
  snapshot: {
    drafts: Record<string, ComposerDraft>
    lastDraftKeys: Record<string, string>
    promotedDrafts?: Record<string, string>
  }
): void {
  rememberCachedLastDraftKeys(snapshot.lastDraftKeys)
  if (snapshot.promotedDrafts) rememberCachedPromotedDrafts(snapshot.promotedDrafts)
  const result = saveComposerDrafts({
    drafts: snapshot.drafts,
    lastDraftKeys: snapshot.lastDraftKeys,
    promotedDrafts: readCachedPromotedDrafts()
  })
  if (result === 'saved') {
    draftPersistenceWarning = undefined
    return
  }
  if (draftPersistenceWarning === result) return
  draftPersistenceWarning = result
  const zh = state.settings.language === 'zh-CN'
  const message = result === 'partial'
    ? zh
      ? '草稿存储空间不足。文字和文件引用已保存，部分图片或已发送提示词的历史可能无法恢复。'
      : 'Draft storage is full. Text and file references were saved. Some images or sent prompt history may not be restored.'
    : result === 'partial-drafts'
      ? zh
        ? '草稿存储空间不足。部分会话的最新改动未保存，重启后可能只恢复上一次保存的版本。'
        : 'Draft storage is full. Some changes were not saved, and some drafts may reopen at an earlier version.'
      : zh
        ? '草稿无法保存，重启后可能无法恢复。'
        : 'This draft could not be saved for restart recovery.'
  // Some callers are inside a Zustand updater; publish the notice after that
  // state transition rather than nesting another store write in it.
  queueMicrotask(() => state.showToast(message, 'warning'))
}

/**
 * Keep the rescued copy of a promoted draft current.
 *
 * A draft chat is promoted to a Pi session file as soon as the composer starts a
 * runtime, while the reader is still typing. The empty session never reaches the
 * index, so the copy under the draft key is what a launch can reopen; every
 * update of the promoted draft therefore mirrors onto that key.
 */
function mirrorPromotedDraft(
  key: string,
  draft: ComposerDraft,
  drafts: Record<string, ComposerDraft>
): Record<string, ComposerDraft> {
  const mirrorKey = readCachedPromotedDrafts()[key]
  if (!mirrorKey || mirrorKey === key) return drafts
  return { ...drafts, [mirrorKey]: draft }
}

function draftWorkspaceKeyForCwd(state: AppStore, cwd: string | undefined): string {
  if (cwd) {
    const matched =
      (state.workspace && samePath(state.workspace.path, cwd) ? state.workspace : undefined) ??
      state.settings.workspaces.find((entry) => samePath(entry.path, cwd))
    if (matched) return draftWorkspaceKey(matched)
    if (
      (state.settings.externalChatFolder && samePath(state.settings.externalChatFolder, cwd)) ||
      (state.info?.sessionRoot && samePath(state.info.sessionRoot, cwd))
    ) {
      return 'projectless'
    }
  }
  return draftWorkspaceKey(state.workspace)
}

/** Drop a promotion link once nothing is left to rescue (sent, or cleared). */
function dropPromotedDraft(
  state: AppStore,
  key: string,
  drafts: Record<string, ComposerDraft>
): Record<string, ComposerDraft> {
  const links = readCachedPromotedDrafts()
  const mirrorKey = links[key]
  if (!mirrorKey) return drafts
  const cwd =
    state.threads[key]?.status.cwd ??
    state.sessions.find((entry) => entry.file === key)?.cwd
  const cleared = forgetLastDraftKey(
    clearedPromotedDraftSnapshot(
      { drafts, lastDraftKeys: readCachedLastDraftKeys(), promotedDrafts: links },
      key,
      draftWorkspaceKeyForCwd(state, cwd)
    ),
    mirrorKey
  )
  rememberCachedPromotedDrafts(cleared.promotedDrafts ?? {})
  rememberCachedLastDraftKeys(cleared.lastDraftKeys)
  return cleared.drafts
}

function flushPendingDraftWrite(): void {
  if (draftSaveTimer !== null) {
    globalThis.clearTimeout(draftSaveTimer)
    draftSaveTimer = null
  }
  const pending = pendingDraftSnapshotWrite
  if (!pending) return
  pendingDraftSnapshotWrite = null
  writeDraftSnapshot(pending.state, {
    drafts: pending.drafts,
    lastDraftKeys: pending.lastDraftKeys,
    promotedDrafts: pending.promotedDrafts
  })
}

function storeDraftBelongsToProject(
  state: Pick<AppStore, 'info'>,
  draftCwd: string | undefined,
  projectPath: string | undefined
): boolean {
  const projectless = state.info?.projectlessRoot
  if (draftCwd && projectless && samePath(draftCwd, projectless)) {
    return !projectPath
  }
  return draftBelongsToProject(draftCwd, projectPath)
}

function persistDraftSnapshot(
  state: AppStore,
  drafts: Record<string, ComposerDraft>,
  lastDraftKey?: string | null,
  options?: { debounce?: boolean }
): void {
  const lastDraftKeys = readCachedLastDraftKeys()
  const workspaceKey = draftWorkspaceKey(state.workspace)
  // A draft can be written while another conversation is on screen (a background
  // run, a scheduled task, the other panel). Recording it under the active
  // project's pointer is how a New chat in that project reopened the draft of
  // the project the write came from — and its folder. A key whose own thread
  // belongs to another folder keeps its pointer where it was.
  const resolvedDraftKey = lastDraftKey ? threadKey(lastDraftKey) : undefined
  const keyCwd = lastDraftKey?.startsWith('draft:') && resolvedDraftKey
    ? (state.threads[resolvedDraftKey] ?? state.threads[lastDraftKey])?.status.cwd
    : undefined
  const crossedProjects = Boolean(
    lastDraftKey && !storeDraftBelongsToProject(state, keyCwd, state.workspace?.path)
  )
  if (!crossedProjects) {
    if (lastDraftKey === null) delete lastDraftKeys[workspaceKey]
    else if (lastDraftKey && !isSideSessionKey(lastDraftKey)) lastDraftKeys[workspaceKey] = lastDraftKey
  }
  rememberCachedLastDraftKeys(lastDraftKeys)

  if (options?.debounce) {
    pendingDraftSnapshotWrite = { state, drafts, lastDraftKeys, promotedDrafts: readCachedPromotedDrafts() }
    if (draftSaveTimer !== null) globalThis.clearTimeout(draftSaveTimer)
    draftSaveTimer = globalThis.setTimeout(() => {
      draftSaveTimer = null
      flushPendingDraftWrite()
    }, DRAFT_SAVE_DEBOUNCE_MS)
    ;(draftSaveTimer as unknown as { unref?: () => void }).unref?.()
    return
  }

  if (draftSaveTimer !== null) {
    globalThis.clearTimeout(draftSaveTimer)
    draftSaveTimer = null
  }
  pendingDraftSnapshotWrite = null
  writeDraftSnapshot(state, { drafts, lastDraftKeys })
}

function persistPromotedDraft(
  state: AppStore,
  from: string,
  drafts: Record<string, ComposerDraft>,
  promotedKey?: string,
  threadCwd?: string
): void {
  if (draftSaveTimer !== null) {
    globalThis.clearTimeout(draftSaveTimer)
    draftSaveTimer = null
  }
  pendingDraftSnapshotWrite = null
  const lastDraftKeys = readCachedLastDraftKeys()
  const promotedDrafts = readCachedPromotedDrafts()
  // A draft chat gets a Pi session file as soon as the composer starts a
  // runtime, which promotes the draft. `promotedDraftSnapshot` keeps the
  // unsent text reachable when that empty session never reaches the index.
  const updated = promotedKey
    ? promotedDraftSnapshot(
        { drafts, lastDraftKeys, promotedDrafts },
        from,
        promotedKey,
        draftWorkspaceKeyForCwd(state, threadCwd)
      )
    : forgetLastDraftKey({ drafts, lastDraftKeys, promotedDrafts }, from)
  writeDraftSnapshot(state, updated)
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', flushPendingDraftWrite)
  window.addEventListener('beforeunload', flushPendingDraftWrite)
  window.addEventListener('blur', flushPendingDraftWrite)
}
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPendingDraftWrite()
  })
}

export interface AppStore {
  info?: AppInfo
  settings: AppSettings
  workspace?: Workspace
  sessions: SessionMeta[]
  status: RuntimeStatus
  agentMode: AgentMode
  hasLiveTaskMode?: boolean
  setAgentMode: (mode: AgentMode, sessionKey?: string) => Promise<void>
  /** Run a task-mode extension command through the live Pi process. */
  runTaskCommand: (command: string, sessionKey?: string) => Promise<string | undefined>
  /**
   * Stop one running or queued subagent task. The id is the `toolCallId:index`
   * the subagent tree shows; a session that is not on screen is targeted by key.
   */
  cancelSubagentTask: (taskId: string, sessionKey?: string) => Promise<void>
  /**
   * Stop a named swarm worker or all active workers with `*`. The lead turn is
   * blocked inside a swarm tool call, so this travels as an extension command.
   */
  stopSwarmWorker: (name: string, sessionKey?: string) => Promise<void>
  /**
   * Disband a named swarm worker (or the whole team when omitted) via the live
   * extension command, retiring idle or failed workers without disturbing peers.
   */
  disbandSwarmWorker: (name: string, sessionKey?: string) => Promise<boolean>
  isStreaming: boolean
  piState?: PiState
  models: ModelInfo[]
  /**
   * Models read from the saved provider list. The picker uses these when the
   * live process has not loaded the latest providers, including in cold chats.
   */
  catalogModels: ModelInfo[]
  /**
   * Whether the model catalog has been read at least once this session.
   *
   * The welcome screen used to probe `providers.list()` on its own whenever it
   * mounted with no models in hand — which is every launch — so a start read the
   * 96 KB catalog **twice** (two `providers:list` handlers, 40 and 58 ms in the
   * launch trace). It waits for this flag instead, and answers from
   * `catalogModels`: one read for the whole app.
   */
  catalogLoaded: boolean
  disabledModelSpecs: string[]
  thinkingLevels: string[]
  commands: PiCommand[]
  stats?: SessionStats
  contextBreakdown?: ContextBreakdown
  items: ThreadItem[]
  historyLoaded?: boolean
  /** True when the active transcript was hydrated from a bounded disk tail. */
  historyTruncated?: boolean
  /** Transcript and run of every conversation, keyed by file path or draft id. */
  threads: Record<string, SessionThread>
  /**
   * Bumps when the shared session-timing store merges records.
   *
   * The usage line memoizes its readings; this lets a startup sync that lands
   * after the panel was first drawn make it read the merged samples again.
   */
  timingRevision: number
  /**
   * Monotonic counter bumped only when thread keys change or a thread's
   * sidebar/dialog metadata changes (`isStreaming`, `notice`, `pendingUiRequests.length`,
   * `firstPrompt`, `sessionFile`) — never on pure text/thinking stream deltas.
   */
  threadsMetaVersion: number
  /**
   * Monotonic counter bumped only when the active thread changes/hydrates/clears
   * or a tool item's lifecycle/details in the active thread changes — never on
   * pure text/thinking deltas or streaming bash stdout progress chunks.
   */
  activeToolsRevision: number
  /**
   * Monotonic counter bumped when any thread's tool lifecycle/details change
   * (or thread keys change) — lets cross-session views such as SubagentPanel
   * ignore 60fps text deltas and streaming bash stdout progress chunks.
   */
  threadsToolsRevision: number
  /**
   * Monotonic counter bumped when active-thread tool/command streaming output
   * (`progress` / inline `output`) or lifecycle changes — subscribed by
   * CommandsPanel detail views without waking UsageBar/TaskPanel/InspectorPanel.
   */
  activeToolProgressRevision: number
  /**
   * Monotonic counter bumped when any thread's tool/command streaming output
   * or lifecycle changes.
   */
  threadsToolProgressRevision: number
  /**
   * Monotonic counter bumped only when `sideSessionKey` changes, hydrates, or a
   * tool item inside the active Side Chat thread changes — never on Main deltas
   * or Side Chat text/thinking deltas.
   */
  sideToolsRevision: number
  /** Side Chat panel open state. */
  sideChatOpen: boolean
  setSideChatOpen: (open: boolean) => void
  /** Currently bound Side Chat thread key (`draft:side:...` or persisted `.jsonl`). */
  sideSessionKey?: string
  /** Attention marks for closed Side Chat sessions, isolated from Main's `sessionNotices`. */
  sideNotices: Record<string, SessionNotice>
  /** Maps canonical Main session key -> bound Side Chat session key. */
  sideByMainKey: Record<string, string>
  /** Reverse map: canonical Side Chat session key -> canonical parent Main session key. */
  sideParentByKey: Record<string, string>
  /** Per-Side-Chat model overrides (never persisted to global `settings.model`). */
  sideModelOverrides: Record<string, SideModelOverride>
  /** Per-Side-Chat reasoning overrides (never persisted to global `settings.thinkingLevel`). */
  sideThinkingOverrides: Record<string, string>
  /** Pending quoted Main-conversation references attached to each Side Chat composer. */
  sideQuotes: Record<string, SideChatReference[]>
  /**
   * Unread/failed marks that outlive the in-memory thread, keyed by session
   * file. A background run's notice must survive a restart so the sidebar can
   * keep pointing at the conversation the reader has not opened yet.
   */
  sessionNotices: Record<string, SessionNotice>
  rememberSessionNotice: (file: string, notice: SessionNotice) => void
  forgetSessionNotice: (file: string) => void
  /**
   * The pull requests each conversation opened with `gh pr create`.
   *
   * A pull request belongs to its branch, and every conversation in the folder
   * shares that branch — so the sidebar marks a row only when *this*
   * conversation created the pull request it is on. Each entry also keeps the
   * page the create printed, because the run may have opened it in another
   * repository than the folder it runs in.
   */
  createdPullRequests: Record<string, CreatedPullRequest[]>
  /** The created pull request pages, read from the pages themselves. */
  createdPullRequestReadings: Record<string, GitPullRequestReading>
  /** Per-session unsent composer text, attachments, pasted chunks, and input history. */
  drafts: Record<string, ComposerDraft>
  updateDraft: (
    sessionKey: string,
    updater: Partial<ComposerDraft> | ((prev: ComposerDraft) => ComposerDraft)
  ) => void
  clearDraft: (sessionKey: string) => void
  /**
   * The next-prompt guess for the conversation on screen, drawn as ghost text
   * behind an empty composer. One suggestion at a time, keyed by its session.
   */
  promptPrediction?: PromptPrediction
  /** Ask for a guess after a turn settled. Silent when the setting is off. */
  requestPromptPrediction: (sessionKey: string) => Promise<void>
  /** Drop the suggestion (and any guess still in flight) for one key, or all. */
  clearPromptPrediction: (sessionKey?: string) => void
  /** Conversation that has not been given a file yet. */
  draftId?: string
  queue: { steering: string[]; followUp: string[] }
  activeSessionFile?: string
  /** Stable identity of the viewed conversation across draft -> file rekeying. */
  clientKey: string
  /** Queue metadata when the viewed session is waiting behind another session holding its cwd. */
  cwdWait?: CwdWaitState | null
  /** The conversation column is showing the plugin/skill marketplace or scheduled tasks instead of the thread. */
  deskPage: 'marketplace' | 'scheduled' | 'settings' | null
  setDeskPage: (page: 'marketplace' | 'scheduled' | 'settings' | null) => void
  /** Session file whose historical messages are being hydrated into the view. */
  hydratingSessionFile?: string
  /** All session keys currently hydrating from disk (supports simultaneous Main + Side hydration). */
  hydratingSessions: Record<string, true>
  /** User messages the active branch can be forked from. */
  forkTargets: ForkTarget[]
  /** True while a fork or an edit rewind is in flight, so the button cannot be pressed twice. */
  forking: boolean
  /** True while a conversation copy is in flight, so it cannot be started twice. */
  duplicating: boolean
  /** The current conversation's undo availability. */
  rewindUndo?: true
  /** Take back the last message edit: restore the branch it moved away from. */
  undoRewind: () => Promise<void>
  /**
   * The execution Pi is running, as far as the client can tell.
   *
   * `working` covers "the model is answering"; `tool_running` is only set
   * while at least one tool call is actually executing. Nothing here
   * pretends to know what Pi does internally.
   */
  run: RunState
  /**
   * Whether the event channel to the Pi process is alive.
   *
   * A lost transport is not a failed run: Pi may still be working. Only
   * `agent_settled` (or an abort the user asked for) settles the run.
   */
  transport: 'connected' | 'disconnected'
  /** Set while Pi is retrying a failed request on its own. */
  retry?: RetryState
  error?: string
  /** The mark of the conversation on screen; the sidebar reads the threads. */
  notice?: SessionNotice
  toast?: {
    id: number
    text: string
    level: 'info' | 'warning' | 'error'
    sessionKey?: string
    openPath?: string
    /** The accessible name of the Open action; exports keep the default. */
    openLabel?: string
  }
  /** Branch and working tree of the open project, when it is a git repo. */
  git?: GitStatus
  /**
   * When `git` was last read, in `Date.now()` milliseconds.
   *
   * A panel that mounts right after another surface read the same tree does not
   * need a second process for it: the Inspector asks on mount, and at launch the
   * project's own read has just landed.
   */
  gitReadAt: number
  /** The pull request GitHub has for the branch of the open project. */
  pullRequest?: GitPullRequestReading
  /** When `pullRequest` was last read, in `Date.now()` milliseconds. */
  pullRequestReadAt: number
  /** The workspace and branch a pull request reading describes. */
  pullRequestKey?: string
  /**
   * The pull request each conversation's own folder is working on, keyed by
   * the folder's normalised path. This is the sidebar's reading: a row names
   * its conversation's folder, not the project on screen.
   */
  sessionPullRequests: Record<string, GitSessionPullRequestReading>
  /** When `sessionPullRequests` was last read, in `Date.now()` milliseconds. */
  sessionPullRequestsReadAt: number
  /** 1 while the app has asked the review panel to open its commit dialog. */
  commitRequest: number
  /** Monotonic counter bumped when a user prompt or inline command is submitted in this conversation. */
  submitSeq?: number
  /** A message the thread has been asked to scroll to and flash. */
  pendingJump?: PendingJump
  /**
   * A project the user asked for while a run was going. The run is never
   * ended for it: the switch happens once `agent_settled` arrives.
   */
  pendingProject?: { path: string | null; name: string }
  /**
   * The branch-menu worktree switch. Turning it on does not create a worktree;
   * the folder is created when the next empty conversation sends its first
   * prompt.
   */
  pendingWorktree: boolean
  setPendingWorktree: (armed: boolean) => void

  /** A blocking extension dialog waiting for an answer. */
  uiRequest?: ExtensionUiRequest
  /** FIFO queue of blocking dialogs for the viewed conversation (`uiRequest === uiRequests[0]`). */
  uiRequests: ExtensionUiRequest[]
  uiStatuses: UiStatusEntry[]
  uiWidgets: UiWidgetEntry[]
  /** Title published by an extension through `setTitle`. */
  uiTitle?: string
  /** Text pushed into the composer through `set_editor_text`. */
  composerText?: string
  /** Per-session text pushed into a composer through `set_editor_text`. */
  composerTexts: Record<string, string>
  /** Text to append to the composer, e.g. a command the user wants to reuse. */
  composerInsert?: { text: string; seq: number; mode?: 'append' | 'replace' }
  /** Per-session queued composer inserts (isolates Main and Side Chat composers). */
  composerInserts: Record<string, { text: string; seq: number; mode?: 'append' | 'replace' }>

  /** Project edit / create dialog state */
  projectDialog: { open: boolean; mode: 'create' | 'edit'; project?: Project } | null
  openProjectDialog: (options?: { mode?: 'create' | 'edit'; project?: Project }) => void
  closeProjectDialog: () => void
  /**
   * A project that was just created and has not been answered for yet. The
   * trust dialog asks once creation is done — the create form is not the place
   * for a decision about running project code.
   */
  trustPrompt: { id: string; name: string; path: string } | null
  openTrustPrompt: (project: { id: string; name: string; path: string }) => void
  closeTrustPrompt: () => void
  /** Record (or clear) one workspace's trust choice and close the prompt. */
  setWorkspaceTrust: (workspaceId: string, trust: boolean | undefined) => Promise<void>

  bootstrap: () => Promise<void>
  openWorkspace: (
    workspace: Workspace | undefined,
    sessionFile?: string,
    sourceAction?: string,
    /**
     * The draft to reopen when no session file is given. A window reload comes
     * back to the exact new chat it was showing, not to the project's last
     * remembered one; a normal open (a project switch, a launch) names none and
     * keeps the remembered draft.
     */
    restoreDraftId?: string
  ) => Promise<string | undefined>
  pickWorkspace: () => Promise<void>
  closeWorkspace: () => Promise<void>
  /**
   * Make the project at `path` the active one.
   *
   * Resolves to the conversation now on screen, or `undefined` when the switch
   * did not happen: a newer navigation owned the screen before the settings
   * write came back. A caller that does something *after* the switch (New chat
   * in this project, Open project) must look at the answer — otherwise it acts
   * on whichever project the reader never left.
   */
  switchProject: (path: string | null, options?: { allowWhileRunning?: boolean }) => Promise<string | undefined>
  /**
   * Make the project at `path` the active one without ending a run that is
   * still going: the conversation stays on screen, and the project is opened
   * once the run settles.
   */
  queueProjectSwitch: (path: string | null) => Promise<void>
  /** Drop a project from the sidebar, whether or not it was registered. */
  removeWorkspace: (target: { id?: string; path: string }, savedSettings?: AppSettings) => Promise<void>
  refreshSessions: (options?: { incremental?: boolean; changed?: string[] }) => Promise<void>
  selectSession: (session: SessionMeta, sourceAction?: string) => Promise<void>
  /** Read a cold conversation from disk into its own thread. Does not start Pi. */
  hydrateSession: (file: string, scope?: 'branch' | 'side') => Promise<void>
  /**
   * Fetch a tool row's full output, for a hydrated conversation whose bridge
   * copy kept a preview of it.
   */
  loadToolOutput: (
    sessionKey: string,
    toolCallId: string,
    options?: { retry?: boolean }
  ) => Promise<void>
  renameSession: (name: string) => Promise<boolean>
  /** Name a conversation from the list, active or not. */
  renameSessionFile: (file: string, name: string) => Promise<boolean>
  /** Copy the current conversation into a new one. */
  duplicateSession: () => Promise<void>
  /** Duplicate a conversation named in the sidebar, switching to the copy. */
  duplicateSessionFrom: (session: SessionMeta) => Promise<void>
  exportSession: () => Promise<void>
  /**
   * Write the conversation on screen as Markdown. Works without a running
   * process: the transcript the reader sees is the document.
   */
  exportSessionMarkdown: () => Promise<void>
  /**
   * Copy a conversation's text from the thread on screen or, when it is cold,
   * from its own session file. The whole transcript or just the last answer.
   */
  copySession: (file: string, kind: 'conversation' | 'answer') => Promise<void>
  /** Put the unread dot back on a conversation without running it. */
  markSessionUnread: (file: string) => void
  deleteSession: (file: string) => Promise<void>
  /** Hide a conversation from the sidebar. Its file stays on disk, and Settings lists it. */
  archiveSession: (file: string) => Promise<void>
  /** Bring an archived conversation back to the sidebar. */
  restoreSession: (file: string) => Promise<void>
  /**
   * Leave the conversation on screen for a new chat. `agentMode` seeds the new
   * draft (and the process that will run it) for an app-driven conversation
   * that needs a working mode regardless of the saved default.
   */
  newChat: (options?: { agentMode?: AgentMode }) => Promise<void>
  ensureRuntime: (sessionKey?: string, sourceAction?: string) => Promise<string>
  prewarmRuntime: (sessionKey?: string, trigger?: 'focus' | 'input') => void
  /** Resolve (or lazily bind) the Side Chat thread for the active Main conversation. */
  ensureSideChatForActiveMain: () => Promise<string | undefined>
  /** Start a fresh Side Chat for the active Main conversation without touching Main. */
  clearActiveSideChat: () => Promise<string | undefined>
  /** Abort only the currently open Side Chat conversation. */
  stopSideChat: () => Promise<void>
  /** Dismiss the error banner of a specific conversation (defaults to active Main). */
  dismissSessionError: (sessionKey?: string) => void
  /** Clear a dead runtime's error/status and boot Pi again for that conversation. */
  restartSession: (sessionKey?: string) => Promise<void>
  /** Attach a Main-conversation quote/reference chip to a Side Chat composer. */
  attachSideReference: (
    input: SideChatReferenceInput,
    sideKey?: string
  ) => SideChatReference | undefined
  /** Remove one attached reference chip from a Side Chat composer. */
  removeSideReference: (idOrSideKey: string, sideKeyOrId?: string) => void
  /** Clear all pending reference chips for a Side Chat composer. */
  clearSideReferences: (sideKey?: string) => void
  /** Send a prompt inside Side Chat, staging live Main context + references beforehand. */
  sendSidePrompt: (
    textOrInput: string | SendSidePromptObjectInput,
    imagesOrOptions?: { data: string; mimeType: string }[] | SendSidePromptOptions,
    options?: SendSidePromptOptions
  ) => Promise<boolean>
  /** Hand off a Side Chat answer or prompt to Main Chat (strictly non-steering). */
  handoffSideToMain: (input: {
    sideSessionKey?: string
    text: string
    mode: SideToMainHandoffMode
  }) => Promise<SideToMainHandoffResult>
  submittingDrafts: Record<string, ComposerSubmission & { nextDraft?: ComposerDraft }>
  submitComposerDraft: (sessionKey: string, submission: ComposerSubmission) => Promise<boolean>
  send: (
    text: string,
    images: { data: string; mimeType: string }[],
    kind?: QueueKind,
    image?: ComposerImageOptions
  ) => Promise<boolean>
  sendPrompt: (
    sessionKey: string,
    text: string,
    images: { data: string; mimeType: string }[],
    kind: QueueKind,
    image?: ComposerImageOptions
  ) => Promise<boolean>
  /** Execute a shell command inline in the thread via Pi's `bash` RPC. */
  runInlineBash: (command: string, excludeFromContext?: boolean, sessionKey?: string) => Promise<boolean>
  stop: () => Promise<void>
  /** Abort one conversation by its id. Does not abort any other, and does not change the view. */
  stopSession: (sessionKey: string) => Promise<void>
  /**
   * Stop the inline `!` commands of one conversation without ending its run.
   *
   * `abort_bash` is the only command-level stop Pi offers, and it has no id:
   * it stops every RPC command this client started in that session. An agent's
   * own shell tool call is not one of them — it is ended by stopping the run.
   */
  stopInlineCommands: (sessionKey: string) => Promise<void>
  /**
   * Clear queued steering / follow-up messages, optionally restoring them to
   * the editor. A session key clears a conversation that is not on screen —
   * the side chat shares this composer, so the default view is not its queue.
   */
  clearQueue: (restoreToEditor?: boolean, sessionKey?: string) => Promise<void>
  setModel: (
    model: ModelInfo,
    options?: { sessionKey?: string; rememberDefaults?: boolean }
  ) => Promise<boolean>
  /** Reload the saved provider list used when Pi has not reported models yet. */
  refreshModelCatalog: () => Promise<void>
  setThinkingLevel: (
    level: string,
    options?: { sessionKey?: string; rememberDefaults?: boolean }
  ) => Promise<boolean>
  /** Switch to the next model of Pi's list, or to the previous one. */
  cycleModel: (direction?: 1 | -1, sessionKey?: string) => Promise<void>
  /** Move to the next reasoning effort, or to the previous one. */
  cycleThinkingLevel: (direction?: 1 | -1, sessionKey?: string) => Promise<void>
  /** Compact the context, optionally with instructions for the summary. */
  compact: (instructions?: string, sessionKey?: string) => Promise<boolean>
  setAutoCompaction: (enabled: boolean) => Promise<void>
  setAutoRetry: (enabled: boolean) => Promise<void>
  /** How steering messages are delivered: one at a time or all at once. */
  setSteeringMode: (mode: 'all' | 'one-at-a-time') => Promise<void>
  /** How follow-up messages are delivered: one at a time or all at once. */
  setFollowUpMode: (mode: 'all' | 'one-at-a-time') => Promise<void>
  refreshState: (sessionKey?: string, options?: { includeCatalog?: boolean; allowRekey?: boolean }) => Promise<void>
  /**
   * Ask Pi for `get_session_stats` right now.
   *
   * Returns `undefined` when no process is running for that conversation —
   * this never starts one — so the caller can fall back to the transcript.
   */
  readSessionStats: (sessionKey?: string) => Promise<SessionStats | undefined>
  /**
   * Keep the visible statistics moving while a run is live.
   *
   * `agent_start` drops the last snapshot so the transcript can drive the
   * usage line; Pi becomes the authority again as soon as an answer lands.
   * This reads only `get_session_stats`, throttled per conversation, so a
   * long tool-heavy run does not wait for `agent_settled` to show its totals.
   * It never starts a process.
   */
  refreshLiveStats: (sessionKey?: string) => void
  refreshInfo: () => Promise<void>
  /** Remember the conversation that is open in the current project. */
  rememberSession: (file: string) => Promise<void>
  reloadMessages: (
    sessionKey?: string,
    history?: Pick<SessionHydrationResult, 'messages' | 'historyTruncated' | 'toolOutputsTruncated'>
  ) => Promise<void>
  refreshCommands: (sessionKey?: string) => Promise<void>
  refreshSkillCommands: (sessionKey?: string) => Promise<void>
  /** Run one of the commands the app itself provides. */
  runAppCommand: (name: string) => Promise<void>
  updateSettings: (patch: Partial<AppSettings>, baseline?: SettingsPatchBaseline) => Promise<void>
  saveProvider: (input: SaveProviderInput) => Promise<{ provider: ProviderProfile; applied: boolean; applyError?: string }>
  removeProvider: (id: string) => Promise<void>
  /** Pin a conversation to the top of the sidebar, or unpin it. */
  togglePin: (file: string) => Promise<void>
  dismissError: () => void
  showToast: (
    message: string,
    level?: 'info' | 'warning' | 'error',
    sessionKey?: string,
    openPath?: string,
    openLabel?: string
  ) => void
  clearToast: () => void
  /** Keep the current toast on screen (the pointer or keyboard is on it). */
  holdToast: () => void
  /** Put the current toast back on its dismissal clock. */
  releaseToast: () => void
  respondUi: (
    response: ExtensionUiResponse,
    target?: { sessionKey?: string; requestId?: string }
  ) => Promise<void>
  dismissUi: (target?: { sessionKey?: string; requestId?: string }) => Promise<void>
  clearComposerText: (sessionKey?: string) => void
  /** Append text to the composer and focus it. */
  insertIntoComposer: (text: string, mode?: 'append' | 'replace', sessionKey?: string) => void
  /**
   * Put a plugin or skill chip in the composer of the conversation on screen,
   * so the reader's next prompt is sent with that entry.
   */
  attachComposerUse: (use: ComposerDraftUse, sessionKey?: string) => void
  refreshForkTargets: (sessionKey?: string) => Promise<void>
  /**
   * Fork into a new conversation before `entryId`; false when the fork was
   * refused or cancelled. The prompt comes back in the new branch's composer
   * unless `keepPrompt` is false, and `images` are re-attached with it.
   */
  forkFrom: (
    entryId: string,
    options?: { keepPrompt?: boolean; images?: { data: string; mimeType: string }[] }
  ) => Promise<boolean>
  /**
   * Fork from a prompt in the transcript. Its text and pictures return to the
   * new branch's composer, ready to send again.
   */
  forkFromMessage: (item: UserItem) => Promise<boolean>
  /**
   * Branch after a turn's answer. With a next prompt the fork lands before it
   * and the composer stays empty; on the last turn the conversation is cloned.
   */
  forkAfterAnswer: (nextPrompt?: UserItem) => Promise<boolean>
  /**
   * Fork a conversation named in the sidebar at its latest state, switching to
   * the branch. The whole transcript comes along; nothing is sent back.
   */
  forkSessionFrom: (session: SessionMeta) => Promise<boolean>
  /**
   * Move this conversation back to before `entryId` in the same session file
   * and put the original prompt back in the composer for editing.
   */
  editMessageFrom: (
    target: string | UserItem,
    text?: string,
    images?: { data: string; mimeType: string }[]
  ) => Promise<void>
  /**
   * Send an edited prompt on the session it belongs to.
   *
   * The transcript's in-place editor's Send: the session tree rewinds to before
   * the prompt, the messages after it go away, and the edited text becomes the
   * next turn of that same conversation. Answers false when the edit was
   * refused or the send failed; the text is then left in the composer.
   */
  submitMessageEdit: (target: string | UserItem, text: string) => Promise<boolean>
  /** Read the branch and the working tree of the open project. */
  /**
   * Read the project's Git status.
   *
   * A background refresh passes `counts: false` and skips the second git process;
   * `ensureGitLineCounts` fills them in for the surfaces that show them.
   */
  refreshGit: (options?: { counts?: boolean; maxAgeMs?: number }) => Promise<void>
  /**
   * Read the pull request GitHub has for the branch of the open project.
   *
   * `gh` is the only client that knows a merged or closed branch's pull
   * request, and it can be missing or signed out, so every answer is a reading
   * rather than an error. The chip beside the branch paints `found` and stays
   * quiet for the rest.
   */
  refreshPullRequest: (options?: { maxAgeMs?: number }) => Promise<void>
  /**
   * Ask for the pull request each folder in `cwds` is working on.
   *
   * The sidebar calls this for the folders of its mounted rows. A read is
   * skipped within `SESSION_PULL_REQUESTS_FRESH_MS` so scrolling a long list
   * does not run a probe per row, and every folder is asked about once even
   * when twelve rows share it.
   */
  refreshSessionPullRequests: (cwds: string[], options?: { maxAgeMs?: number }) => Promise<void>
  /**
   * Ask GitHub about pull request pages a conversation created.
   *
   * A created pull request can live in another repository than the
   * conversation's folder, so its page is the reading's identity; a page read
   * within `SESSION_PULL_REQUESTS_FRESH_MS` is not asked again.
   */
  refreshCreatedPullRequests: (urls: string[], options?: { maxAgeMs?: number }) => Promise<void>
  /** Fill the ± line counts of a status that was read without them. */
  ensureGitLineCounts: () => Promise<void>
  /**
   * Ask for a git read at most once per `delayMs`.
   *
   * The working tree changes while Pi edits, so the review list has to follow
   * a run rather than wait for it to settle. A burst of edits collapses into
   * one trailing read.
   */
  scheduleGitRefresh: (delayMs?: number) => void
  /**
   * Commit the staged files, or — with `includeUnstaged` — stage everything
   * first and commit the whole working tree. Also refreshes the git state.
   */
  commitChanges: (message: string, includeUnstaged: boolean, expectedRoot: string) => Promise<GitCommitResult>
  /** Move one file into (or out of) the index and refresh the git state. */
  stageFile: (file: string, expectedRoot: string) => Promise<GitCommitResult>
  unstageFile: (file: string, expectedRoot: string) => Promise<GitCommitResult>
  stageAll: (expectedRoot: string) => Promise<GitCommitResult>
  unstageAll: (expectedRoot: string) => Promise<GitCommitResult>
  pushGit: (expectedRoot: string) => Promise<GitCommitResult>
  pullGit: (expectedRoot: string) => Promise<GitCommitResult>
  /** Ask the review panel to open its commit dialog. */
  requestCommit: () => void
  /** The panel opened the dialog; forget the request. */
  consumeCommitRequest: () => void
  /** Open the conversation of a search hit and take the reader to the message. */
  openSearchHit: (hit: SessionSearchHit, query: string) => Promise<void>
  /** The thread found the message (or gave up); forget the request. */
  consumeJump: () => void
}

const DEFAULT_SETTINGS: AppSettings = {
  workspaces: [],
  projectOrder: [],
  activeWorkspaceId: null,
  pinnedSessions: [],
  theme: 'dark',
  language: 'en',
  fontScale: 1,
  diffSplit: false,
  drawerWidth: 520,
  trustProject: true,
  permissionMode: 'ask',
  desktopNotifications: true,
  memoriesEnabled: true,
  memoryGeneration: true,
  memorySkipExternalContext: true
}

let toastTimer: ReturnType<typeof setTimeout> | null = null
let toastSequence = 0
let toastHeld = false
let unsubscribeRuntime: (() => void) | undefined
let bootstrapPromise: Promise<void> | undefined

if (import.meta.hot) {
  import.meta.hot.dispose(() => unsubscribeRuntime?.())
}

/**
 * The project of a queued switch, kept outside the store: the queue is
 * checked from inside the store's own callbacks, and a state field would make
 * every one of those reads depend on the last render.
 */
let pendingProjectPath: string | null | undefined

/**
 * The openWorkspace call that owns the screen.
 *
 * A slower view read must not paint over a newer one. Runtime traffic has
 * its own owner and continues to update background conversations.
 */
let workspaceEpoch = 0
let projectTransitionTarget: string | null | undefined
/**
 * The project that owns the screen, as opposed to the conversation on it.
 *
 * `workspaceEpoch` also moves for view-only changes — a new chat, a sidebar
 * click — so it cannot guard a read that describes the project rather than
 * the view. The conversation list is one of those reads: a new chat while it
 * is in flight must not throw the fresh list away.
 */
let projectEpoch = 0
let sessionListRequest = 0
let sessionMutationSeq = 0
let sessionsRefreshInFlight: {
  epoch: number
  mutation: number
  /** An incremental refresh answers differently from a full one; never share theirs. */
  incremental: boolean
  changed: ReadonlySet<string>
  pendingChanged: Set<string>
  followUpPromise?: Promise<void>
  promise: Promise<void>
} | null = null
/**
 * How long the launch waits for the session index.
 *
 * `bootstrap` awaits the list before it lets go of the startup screen, and the
 * main process scans every session folder on a cold start. Without a deadline a
 * stalled folder (a sleeping drive, a network home) froze the app behind an
 * inert splash for good.
 */
const SESSION_LIST_TIMEOUT_MS = 20_000
/** Prevent older Pi state reads from overwriting a newer snapshot per thread. */
let refreshStateRequestSequence = 0
const refreshStateRequests = new Map<string, number>()
/**
 * One live `get_session_stats` per conversation at a time, and the earliest
 * moment the next one may start. A tool-heavy turn ends a message every few
 * seconds; asking Pi after each of them is enough to keep the usage line and
 * the context ring moving without flooding the RPC pipe.
 */
const LIVE_STATS_INTERVAL_MS = 1_500
const MAX_SESSION_TRACKER_ENTRIES = 200
const liveStatsAt = new Map<string, number>()
const liveStatsInFlight = new Map<string, Promise<void>>()
/**
 * A run's start invalidates a read that was already in flight: it describes
 * the session before this run's first token, and letting it land would mask
 * the fresh transcript numbers with the previous totals.
 */
const liveStatsEpoch = new Map<string, number>()

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, limit = MAX_SESSION_TRACKER_ENTRIES): void {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function addBoundedSet<T>(set: Set<T>, value: T, limit = MAX_SESSION_TRACKER_ENTRIES): void {
  if (set.has(value)) set.delete(value)
  set.add(value)
  while (set.size > limit) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}
let modelCatalogRequestSequence = 0
/** Per-session lock so Main and Side Chat model/effort changes never block each other. */
const agentSettingSelectionsInFlight = new Set<string>()
/** Owners whose compact RPC is still running. Pi aborts the previous compaction
 *  when a second `compact` command lands, so a double click used to cancel the
 *  first run and report it as a failure. */
const compactionInFlight = new Set<string>()
/** Deduplicates concurrent `ensureSideChatForActiveMain` calls per Main key. */
const sideResolveInFlight = new Map<string, Promise<string | undefined>>()
let modelPreferenceSequence = 0
let modelPreferenceValue: string | null | undefined
let thinkingPreferenceSequence = 0
let thinkingPreferenceValue: string | null | undefined
let sessionSettingsQueue: Promise<void> = Promise.resolve()

function queueSessionSettings<T>(operation: () => Promise<T>): Promise<T> {
  const result = sessionSettingsQueue.then(operation, operation)
  sessionSettingsQueue = result.then(() => undefined, () => undefined)
  return result
}

/** How long a burst of file edits waits before one git read of the tree. */
const GIT_REFRESH_DEBOUNCE_MS = 700
/** Match supervisor's shutdown queue-clear budget so `abort` never waits 30 s behind a saturated child. */
const STOP_CLEAR_QUEUE_TIMEOUT_MS = 1_000
let gitRefreshTimer: number | null = null
const HIDDEN_EVENT_FLUSH_MS = 100
/** A status reading younger than this answers a panel mount without starting git again. */
export const PROJECT_GIT_FRESH_MS = 1_500
let gitStatusRequest = 0
let gitMutationSeq = 0
let gitRefreshInFlight: { epoch: number; mutation: number; counts: boolean; promise: Promise<void> } | null = null
let gitLineCountsRequest = 0
let gitLineCountsInFlight: { epoch: number; mutation: number; promise: Promise<void> } | null = null
/** A pull-request reading younger than this answers a mount without a probe. */
export const PULL_REQUEST_FRESH_MS = 30_000
/** How long the sidebar's per-folder readings are trusted before re-probing. */
export const SESSION_PULL_REQUESTS_FRESH_MS = 60_000
const createdPullRequestReads = new Set<string>()
/** Pages asked per IPC call, so the first group fills the card while the rest load. */
const CREATED_PULL_REQUEST_READ_BATCH = 6
// The composer's ghost-text guess. `pending` names the one conversation whose
// model call is in flight, so an edit or a switch there invalidates its answer
// instead of letting it land on a box the reader has already moved on from.
let promptPredictionRequestSequence = 0
let promptPredictionPendingKey = ''
let pullRequestRequest = 0
let pullRequestInFlight: {
  epoch: number
  key: string
  promise: Promise<void>
  /** The one re-probe a forced caller asked for while this probe ran. */
  followUp?: Promise<void>
} | null = null
let sessionPullRequestsRequest = 0
let sessionPullRequestsInFlight: {
  promise: Promise<void>
  asked: Set<string>
  answered: Set<string>
  followUp?: Promise<void>
} | null = null
/**
 * Conversations whose current run has touched the working tree.
 *
 * A turn that only talked changes no file, and a status read at its settle is a
 * git process for an answer that did not change: 261–508 ms of main-process work
 * the turn audit (`scripts/perf/turn-ipc.mjs`) reads per turn. A turn whose tools
 * did write is refreshed at its settle, as before.
 */
const workingTreeTouched = new Set<string>()

/**
 * Conversations whose current run may have changed a branch's pull request.
 *
 * A settled turn used to force three `gh` probes — the project's branch, the
 * conversation's folder, and every page the conversation opened — because it
 * "wrote to the tree". A pull request is not changed by an edit on disk: it
 * changes on a `gh pr …` command or on a push, which is what a run's own shell
 * tools say. The probes are paid for those turns only, and the chip's window
 * focus and its freshness window still cover a pull request changed elsewhere.
 */
const pullRequestNews = new Set<string>()

/** A project switch: the view and the project both move. */
function beginProjectChange(target: string | null): number {
  projectTransitionTarget = target
  ++projectEpoch
  return ++workspaceEpoch
}

/** A view-only change: the conversation on screen moves, the project does not. */
function beginViewChange(): number {
  projectTransitionTarget = undefined
  return ++workspaceEpoch
}
const threadAliases = new Map<string, string>()
const threadAliasesByTarget = new Map<string, Set<string>>()
/** One restore attempt per conversation and saved model, so a miss does not loop. */
const modelRestoreAttempts = new Set<string>()
/** Conversations whose live process has already been told to retry rate limits. */
const retryArmed = new Set<string>()
/** Composer-focused sessions whose startup is only speculative until Send. */
const prewarmOnlyRuntimes = new Set<string>()
// An idle retirement looks ready in the UI. Remember that exact reading
// until the first interaction, without keeping closed conversations alive.
const retiredRuntimeStatuses = new WeakSet<RuntimeStatus>()
// Ready and prewarm adoption can both ask for the same catalog while the
// first prompt is waiting. Use the client key, which survives draft rekeys.
const firstPromptReads = new Map<string, { requested: boolean }>()

function refreshRuntimeDetails(store: AppStore, key: string, allowRekey: boolean) {
  const pending = firstPromptReads.get(composerClientKey(store, key))
  if (pending) {
    pending.requested = true
    return
  }
  void store.refreshCommands(key)
  void store.refreshState(key, { allowRekey }).catch(() => undefined)
}

/**
 * Arrival timestamps (`Date.now()`) keyed by `ExtensionUiRequest.id`.
 *
 * Kept at module scope so timed countdowns survive tab switches and queuing
 * without changing the shared protocol type.
 */
export const extensionUiReceivedAt = new Map<string, number>()
/** Grace period after Pi's dialog timeout before pruning the stale modal entry. */
const EXTENSION_UI_TIMEOUT_GRACE_MS = 300
const extensionUiExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>()

function clearExtensionUiMeta(ids: Iterable<string>): void {
  for (const id of ids) {
    const timer = extensionUiExpiryTimers.get(id)
    if (timer !== undefined) {
      clearTimeout(timer)
      extensionUiExpiryTimers.delete(id)
    }
    extensionUiReceivedAt.delete(id)
  }
}

function clearThreadExtensionUiMeta(thread: Pick<SessionThread, 'uiRequest' | 'uiRequests'> | undefined): void {
  if (!thread) return
  const ids: string[] = []
  if (thread.uiRequest?.id) ids.push(thread.uiRequest.id)
  if (thread.uiRequests) {
    for (const entry of thread.uiRequests) {
      if (entry.id) ids.push(entry.id)
    }
  }
  if (ids.length > 0) clearExtensionUiMeta(ids)
}
/** How long a conversation has to stay on screen before Pi is started for it. */
const PREWARM_DELAY_MS = 1000
/**
 * A new chat starts Pi while the reader is still typing.
 *
 * The delay is the store's own tick rather than a person's pause: the view has
 * to settle (and a click that immediately moves on has to be able to cancel it)
 * before a process is spent on it, but every millisecond here is a millisecond
 * the first send waits.
 */
const NEW_CHAT_PREWARM_DELAY_MS = 0
let scheduledPrewarmTimer: ReturnType<typeof setTimeout> | null = null
let scheduledPrewarmKey: string | null = null
let scheduledSidePrewarmTimer: ReturnType<typeof setTimeout> | null = null
let scheduledSidePrewarmKey: string | null = null
interface PendingModelSelection {
  apply: (key: string) => Promise<unknown>
  duringStartup?: true
  result?: Promise<unknown>
}
const pendingModelSelections = new Map<string, PendingModelSelection>()
const runtimeEnsuresInFlight = new Set<{ key: string }>()
function hasRuntimeEnsure(key: string): boolean {
  for (const ensure of runtimeEnsuresInFlight) {
    if (threadKey(ensure.key) === key) return true
  }
  return false
}
/** A reasoning effort chosen for a cold resumed Side Chat session. */
const pendingThinkingSelections = new Map<string, string>()

export const MAX_CACHED_INACTIVE_THREADS = 10

const sessionAccessLru: string[] = []

export function touchSessionLru(file: string): void {
  if (!file || file.startsWith('draft:')) return
  const index = sessionAccessLru.indexOf(file)
  if (index !== -1) {
    sessionAccessLru.splice(index, 1)
  }
  sessionAccessLru.push(file)
}

export function forgetSessionLru(file: string): void {
  const index = sessionAccessLru.indexOf(file)
  if (index !== -1) {
    sessionAccessLru.splice(index, 1)
  }
}

export function getSessionAccessLru(): readonly string[] {
  return sessionAccessLru
}

const hydrationInFlight = new Map<string, Promise<void>>()
/**
 * Tool rows of one conversation waiting for a single read of their session file.
 *
 * Rows that open together are read in one scan: a conversation can hold many
 * previewed rows whose text lives in the same file, and reading the file once
 * per row made reopening a large conversation pay per expanded row.
 */
interface ToolOutputBatch {
  ids: Set<string>
  hadTruncatedDetails: Map<string, boolean>
  timer: ReturnType<typeof setTimeout> | undefined
  flushing: boolean
  apply: SetState | undefined
}
const toolOutputBatches = new Map<string, ToolOutputBatch>()
/** How long a batch waits for the rows that open with it. */
const TOOL_OUTPUT_BATCH_MS = 40

function toolOutputBatchFor(key: string): ToolOutputBatch {
  let batch = toolOutputBatches.get(key)
  if (!batch) {
    batch = {
      ids: new Set(),
      hadTruncatedDetails: new Map(),
      timer: undefined,
      flushing: false,
      apply: undefined
    }
    toolOutputBatches.set(key, batch)
  }
  return batch
}

function scheduleToolOutputBatch(key: string): void {
  const batch = toolOutputBatchFor(key)
  if (batch.timer !== undefined || batch.flushing) return
  batch.timer = setTimeout(() => {
    batch.timer = undefined
    void flushToolOutputBatch(key)
  }, TOOL_OUTPUT_BATCH_MS)
}

/** Read every queued row of one conversation in one scan, then patch each row. */
async function flushToolOutputBatch(key: string): Promise<void> {
  const batch = toolOutputBatches.get(key)
  if (!batch || batch.flushing || batch.ids.size === 0) return
  const apply = batch.apply
  if (!apply) return
  const ids = [...batch.ids]
  const detailsWereTruncated = new Map(batch.hadTruncatedDetails)
  batch.ids.clear()
  batch.hadTruncatedDetails.clear()
  batch.flushing = true
  try {
    const found = await window.pi.sessions.toolOutputs(key, ids)
    apply((state) => {
      let items = state.items
      for (const id of ids) {
        const full = found[id]
        if (!full) {
          items = patchTool(items, id, { resultLoading: false, resultLoadFailed: true })
          continue
        }
        const hadTruncatedDetails = detailsWereTruncated.get(id) === true
        items = patchTool(items, id, {
          result: full.text,
          resultLoading: false,
          resultLoadFailed: false,
          // The main process bounds one read; a longer result keeps the mark with
          // the length it really has, so the row can say so — and details it
          // refused to carry keep their own mark so the page can retry.
          resultTruncated:
            full.totalChars > full.text.length || (hadTruncatedDetails && full.details === undefined),
          resultChars: full.totalChars,
          detailsTruncated: hadTruncatedDetails && full.details === undefined,
          // The details carry the screenshot a `computer` row draws and the child
          // transcripts a `subagent` task opens; the hydrated copy left them out,
          // so the row fills in here.
          ...(full.details === undefined ? {} : { details: full.details })
        })
      }
      return { items }
    })
  } catch {
    apply((state) => ({
      items: ids.reduce(
        (items, id) => patchTool(items, id, { resultLoading: false, resultLoadFailed: true }),
        state.items
      )
    }))
  } finally {
    batch.flushing = false
    if (batch.ids.size > 0) scheduleToolOutputBatch(key)
    else toolOutputBatches.delete(key)
  }
}
let pendingRewind: { sessionKey: string; error?: string } | undefined
/** The same watch, for the command that takes an edit back. */
let pendingUndoRewind: { sessionKey: string; error?: string } | undefined
const inlineBashCounts = new Map<string, number>()
const respondingUiIds = new Set<string>()

/**
 * Prompts the reader submitted that the main process has not handed to Pi yet.
 *
 * The supervisor answers `prompt` only once the working folder is free, so a
 * message can sit inside the desktop while the composer is already empty. A
 * `queued` event from the supervisor is the proof that this happened, and is
 * the moment its bubble is revealed; a prompt that Pi takes directly never
 * needs one.
 */
const queuedPromptDrafts = new Map<string, UserItem[]>()

function rememberQueuedPrompt(sessionKey: string, prompt: UserItem): void {
  const key = threadKey(sessionKey)
  const list = queuedPromptDrafts.get(key)
  if (list) list.push(prompt)
  else queuedPromptDrafts.set(key, [prompt])
}

function forgetQueuedPrompt(sessionKey: string, id: string): void {
  const key = threadKey(sessionKey)
  const list = queuedPromptDrafts.get(key)
  if (!list) return
  const next = list.filter((entry) => entry.id !== id)
  if (next.length > 0) queuedPromptDrafts.set(key, next)
  else queuedPromptDrafts.delete(key)
}

function takeQueuedPrompts(sessionKey: string): UserItem[] {
  const key = threadKey(sessionKey)
  const list = queuedPromptDrafts.get(key)
  if (!list || list.length === 0) return []
  queuedPromptDrafts.delete(key)
  return list
}

/**
 * Follow-ups this client handed to Pi that are waiting in its queue.
 *
 * `queue_update` carries bare strings, so a message another writer puts in the
 * same queue — an extension calling `pi.sendUserMessage(…, { deliverAs:
 * 'followUp' })` to report a delegate, say — is indistinguishable from the
 * reader's own follow-up there. The queue card is the reader's parking place:
 * only what this client queued is listed on it, and only that goes back in the
 * editor when the queue is recalled. Injected notices stay in Pi's queue (a
 * clear empties the whole queue — Pi has no selective form); they are the
 * agent's context, not the reader's words.
 *
 * The count is per text, because Pi's queue can hold the same message twice
 * and its own delivery matches entries by text too.
 */
const clientQueuedFollowUps = new Map<string, Map<string, number>>()

/**
 * Slash commands this client sent that may reach Pi's queue as other text.
 *
 * Pi expands `/skill:<name> <args>` into the skill's `<skill …>` block before
 * queueing it, so the queue holds a string the reader never typed. The send is
 * kept until a `queue_update` accounts for it (queued verbatim, or claimed by
 * its expansion shape) or the prompt response says it was not queued at all.
 */
const pendingSlashFollowUps = new Map<string, string[]>()

const SKILL_COMMAND = /^\/skill:(\S+)(?:\s+([\s\S]*))?$/

/**
 * Pi's follow-up queue as the last `queue_update` reported it.
 *
 * A claim is released when an entry this side saw in Pi's queue is no longer
 * there: Pi delivered it (or the process dropped it). Text this side claimed
 * but never saw reported — a prompt still waiting at the folder gate — is
 * never released by absence alone, because it has not reached Pi yet.
 */
const rawFollowUpSeen = new Map<string, Map<string, number>>()

function releaseDeliveredFollowUps(sessionKey: string, queued: readonly string[]): void {
  const key = threadKey(sessionKey)
  const next = new Map<string, number>()
  for (const text of queued) next.set(text, (next.get(text) ?? 0) + 1)
  const previous = rawFollowUpSeen.get(key)
  if (next.size === 0) rawFollowUpSeen.delete(key)
  else rawFollowUpSeen.set(key, next)
  const counts = clientQueuedFollowUps.get(key)
  if (!previous || !counts) return
  let changed = false
  for (const [text, before] of previous) {
    const gone = before - (next.get(text) ?? 0)
    if (gone <= 0) continue
    const claimed = counts.get(text) ?? 0
    if (claimed <= 0) continue
    const released = Math.min(claimed, gone)
    if (released >= claimed) counts.delete(text)
    else counts.set(text, claimed - released)
    changed = true
  }
  if (counts.size === 0) clientQueuedFollowUps.delete(key)
  if (changed) saveClientFollowUps()
}

/** Pi's `_expandSkillCommand` shape: the skill's block, then the typed args. */
function matchesSkillExpansion(sent: string, queued: string): boolean {
  const match = SKILL_COMMAND.exec(sent.trim())
  if (!match) return false
  if (!queued.startsWith(`<skill name="${match[1]}"`)) return false
  const args = (match[2] ?? '').trim()
  return args ? queued.trimEnd().endsWith(args) : true
}

/**
 * Move a slash send's claim to the text Pi actually queued.
 *
 * Only Pi's own deterministic expansion is claimed: an entry that starts with
 * the skill's own `<skill name="…">` block and ends with the typed arguments.
 * Anything else stays unmatched (a prompt template's expansion has no shape
 * this side can recognise), which hides the entry rather than ever claiming
 * a message another writer injected.
 */
function claimExpandedFollowUps(sessionKey: string, queued: readonly string[]): void {
  const key = threadKey(sessionKey)
  const pending = pendingSlashFollowUps.get(key)
  if (!pending || pending.length === 0) return
  const counts = clientQueuedFollowUps.get(key)
  let changed = false
  const remaining = [...pending]
  for (const sent of pending) {
    if (queued.includes(sent)) {
      remaining.splice(remaining.indexOf(sent), 1)
      continue
    }
    const expanded = queued.find((text) => matchesSkillExpansion(sent, text))
    const claimed = counts?.get(sent) ?? 0
    if (!expanded || claimed <= 0) continue
    if (claimed <= 1) counts!.delete(sent)
    else counts!.set(sent, claimed - 1)
    counts!.set(expanded, (counts!.get(expanded) ?? 0) + 1)
    remaining.splice(remaining.indexOf(sent), 1)
    changed = true
  }
  if (remaining.length > 0) pendingSlashFollowUps.set(key, remaining)
  else pendingSlashFollowUps.delete(key)
  if (changed) saveClientFollowUps()
}


/**
 * The registry survives a reload of this same window, because Pi (and the
 * queue it is holding) does too: a renderer crash is recovered by reloading
 * the window while the main process keeps the run going. `sessionStorage` is
 * the one store that survives that reload and dies with the window; a store
 * that refuses the record costs ownership only across the reload.
 */
const CLIENT_FOLLOW_UPS_KEY = 'pi-desktop.client-queued-follow-ups.v1'
let clientFollowUpsLoaded = false

function followUpsStorage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.sessionStorage
  } catch {
    return undefined
  }
}

function loadClientFollowUps(): void {
  if (clientFollowUpsLoaded) return
  clientFollowUpsLoaded = true
  try {
    const raw = followUpsStorage()?.getItem(CLIENT_FOLLOW_UPS_KEY)
    if (!raw) return
    const stored = JSON.parse(raw) as Record<string, Record<string, unknown>>
    for (const [key, counts] of Object.entries(stored)) {
      if (!counts || typeof counts !== 'object') continue
      const entries = new Map<string, number>()
      for (const [text, count] of Object.entries(counts)) {
        if (typeof count === 'number' && Number.isFinite(count) && count > 0) entries.set(text, count)
      }
      if (entries.size > 0) clientQueuedFollowUps.set(key, entries)
    }
  } catch {
    // An unreadable record is no record: ownership then rests on this renderer.
  }
}

function saveClientFollowUps(): void {
  const storage = followUpsStorage()
  if (!storage) return
  try {
    if (clientQueuedFollowUps.size === 0) {
      storage.removeItem(CLIENT_FOLLOW_UPS_KEY)
      return
    }
    const stored: Record<string, Record<string, number>> = {}
    for (const [key, counts] of clientQueuedFollowUps) stored[key] = Object.fromEntries(counts)
    const payload = JSON.stringify(stored)
    // sessionStorage is small; a record this large is dropped rather than
    // failing every later write. Losing it costs ownership across a reload.
    if (payload.length > 262_144) storage.removeItem(CLIENT_FOLLOW_UPS_KEY)
    else storage.setItem(CLIENT_FOLLOW_UPS_KEY, payload)
  } catch {
    // A full or unavailable store costs ownership across a reload, nothing else.
  }
}

/** Tests only: forget this renderer's copy the way a reload does, storage intact. */
export function resetClientFollowUpsForTests(): void {
  clientQueuedFollowUps.clear()
  clientFollowUpsLoaded = false
}

function rememberClientFollowUp(sessionKey: string, text: string): void {
  loadClientFollowUps()
  const key = threadKey(sessionKey)
  const counts = clientQueuedFollowUps.get(key) ?? new Map<string, number>()
  counts.set(text, (counts.get(text) ?? 0) + 1)
  clientQueuedFollowUps.set(key, counts)
  if (text.trim().startsWith('/')) {
    const pending = pendingSlashFollowUps.get(key)
    if (pending) pending.push(text)
    else pendingSlashFollowUps.set(key, [text])
  }
  // A claim outlives delivery until a clear, stop or crash settles the whole
  // queue, so bound the oldest ones; a queue never holds this many at once.
  while (counts.size > 256) {
    const oldest = counts.keys().next().value
    if (oldest === undefined) break
    counts.delete(oldest)
  }
  saveClientFollowUps()
}

function forgetClientFollowUp(sessionKey: string, text: string): void {
  loadClientFollowUps()
  const key = threadKey(sessionKey)
  const pending = pendingSlashFollowUps.get(key)
  if (pending) {
    const index = pending.indexOf(text)
    if (index >= 0) {
      pending.splice(index, 1)
      if (pending.length === 0) pendingSlashFollowUps.delete(key)
    }
  }
  const counts = clientQueuedFollowUps.get(key)
  if (!counts) return
  const count = counts.get(text) ?? 0
  if (count <= 1) counts.delete(text)
  else counts.set(text, count - 1)
  if (counts.size === 0) clientQueuedFollowUps.delete(key)
  saveClientFollowUps()
}

function clearClientFollowUps(sessionKey: string): void {
  loadClientFollowUps()
  const key = threadKey(sessionKey)
  clientQueuedFollowUps.delete(key)
  pendingSlashFollowUps.delete(key)
  rawFollowUpSeen.delete(key)
  saveClientFollowUps()
}

/** Keep only the entries this client queued; each registry entry answers for one. */
function pickClientFollowUps<T>(sessionKey: string, entries: readonly T[], textOfEntry: (entry: T) => string): T[] {
  loadClientFollowUps()
  const counts = clientQueuedFollowUps.get(threadKey(sessionKey))
  if (!counts || counts.size === 0) return []
  const remaining = new Map(counts)
  const kept: T[] = []
  for (const entry of entries) {
    const text = textOfEntry(entry)
    const count = remaining.get(text) ?? 0
    if (count <= 0) continue
    remaining.set(text, count - 1)
    kept.push(entry)
  }
  return kept
}

/**
 * Drop the interjection bubbles a process died holding.
 *
 * A steering message stands in the turn as soon as Pi queues it, and Pi echoes
 * it back in `message_start` when it reaches the agent. Most settles do not
 * touch that queue: Pi keeps steering messages across an abort (an extension
 * calling `ctx.abort()`) and even across a failed attempt, and the next run
 * polls them before its first request. Only the process itself can lose them,
 * so only a crashed settle drops the bubbles — the app's own stop empties the
 * queue through `clear_queue` and clears their bubbles itself.
 */
function dropUndeliveredSteers(items: ThreadItem[]): ThreadItem[] {
  const kept = items.filter(
    (item) => !(item.kind === 'user' && item.pending && item.steering)
  )
  return kept.length === items.length ? items : kept
}

function migrateQueuedPrompts(from: string, to: string): void {
  const list = queuedPromptDrafts.get(from)
  if (list) {
    queuedPromptDrafts.delete(from)
    const existing = queuedPromptDrafts.get(to)
    queuedPromptDrafts.set(to, existing ? [...existing, ...list] : list)
  }
  // A follow-up waiting in Pi's queue for a draft is the same message after
  // the draft becomes a file, so its record moves with the conversation.
  loadClientFollowUps()
  const counts = clientQueuedFollowUps.get(from)
  if (counts) {
    clientQueuedFollowUps.delete(from)
    const existing = clientQueuedFollowUps.get(to)
    if (existing) for (const [text, count] of counts) existing.set(text, (existing.get(text) ?? 0) + count)
    else clientQueuedFollowUps.set(to, counts)
    saveClientFollowUps()
  }
  const pending = pendingSlashFollowUps.get(from)
  if (pending) {
    pendingSlashFollowUps.delete(from)
    const existing = pendingSlashFollowUps.get(to)
    pendingSlashFollowUps.set(to, existing ? [...existing, ...pending] : pending)
  }
  const seen = rawFollowUpSeen.get(from)
  if (seen) {
    rawFollowUpSeen.delete(from)
    if (!rawFollowUpSeen.has(to)) rawFollowUpSeen.set(to, seen)
  }
}

function hasThreadWork(thread: SessionThread): boolean {
  if (thread.items.length > 0) return true
  if (thread.isStreaming) return true
  if (thread.run.compaction) return true
  if (thread.uiRequest || (thread.uiRequests && thread.uiRequests.length > 0)) return true
  if (thread.queue.steering.length > 0 || thread.queue.followUp.length > 0) return true
  return thread.run.phase !== 'idle' && !thread.run.settled
}

function normalizeProtectedKeys(keys?: string | Iterable<string>): Set<string> {
  const protectedSet = new Set<string>()
  if (!keys) return protectedSet
  if (typeof keys === 'string') {
    if (keys) {
      protectedSet.add(keys)
      protectedSet.add(threadKey(keys))
    }
    return protectedSet
  }
  for (const key of keys) {
    if (!key) continue
    protectedSet.add(key)
    protectedSet.add(threadKey(key))
  }
  return protectedSet
}

function protectedSessionKeys(
  state: Pick<AppStore, 'activeSessionFile' | 'draftId' | 'sideSessionKey'>,
  ...extra: (string | undefined)[]
): Set<string> {
  const set = new Set<string>()
  const mainKey = viewKeyOf(state)
  if (mainKey) {
    set.add(mainKey)
    set.add(threadKey(mainKey))
  }
  if (state.sideSessionKey) {
    set.add(state.sideSessionKey)
    set.add(threadKey(state.sideSessionKey))
  }
  for (const key of extra) {
    if (!key) continue
    set.add(key)
    set.add(threadKey(key))
  }
  return set
}

/** Remove abandoned empty `draft:` threads when switching views so they never accumulate in `threads`. */
function pruneIdleDraftThreads(
  threads: Record<string, SessionThread>,
  keepKeys?: string | Iterable<string>
): Record<string, SessionThread> {
  const protectedSet = normalizeProtectedKeys(keepKeys)
  let next: Record<string, SessionThread> | undefined
  for (const [key, thread] of Object.entries(threads)) {
    if (!key.startsWith('draft:')) continue
    if (protectedSet.has(key) || protectedSet.has(threadKey(key))) continue
    if (hasThreadWork(thread)) continue
    next ??= { ...threads }
    delete next[key]
  }
  return next ?? threads
}

export function enforceSessionLru(
  threads: Record<string, SessionThread>,
  activeKeys?: string | Iterable<string>,
  maxInactive = MAX_CACHED_INACTIVE_THREADS
): Record<string, SessionThread> {
  const protectedSet = normalizeProtectedKeys(activeKeys)

  // Identify loaded inactive threads safe for memory eviction
  const inactiveLoadedKeys: string[] = []
  for (const [key, thread] of Object.entries(threads)) {
    if (key.startsWith('draft:')) continue
    if (protectedSet.has(key) || protectedSet.has(threadKey(key))) continue
    if (thread.version === 0 || thread.items.length === 0) continue
    if (thread.isStreaming) continue
    if (thread.run.phase !== 'idle' && !thread.run.settled) continue
    if (thread.run.compaction) continue
    if (thread.queue.steering.length > 0 || thread.queue.followUp.length > 0) continue
    if (thread.uiRequest || (thread.uiRequests && thread.uiRequests.length > 0)) continue
    inactiveLoadedKeys.push(key)
  }

  if (inactiveLoadedKeys.length <= maxInactive) return threads

  const accessOrder = new Map<string, number>()
  sessionAccessLru.forEach((key, index) => accessOrder.set(key, index))
  // Sort candidate inactive keys by LRU (oldest first).
  inactiveLoadedKeys.sort((a, b) => {
    const orderA = accessOrder.get(a) ?? -1
    const orderB = accessOrder.get(b) ?? -1
    return orderA - orderB
  })

  const toEvictCount = inactiveLoadedKeys.length - maxInactive
  const toEvict = new Set(inactiveLoadedKeys.slice(0, toEvictCount))

  let changed = false
  const nextThreads: Record<string, SessionThread> = { ...threads }
  for (const key of toEvict) {
    const thread = threads[key]
    if (thread) {
      nextThreads[key] = {
        ...thread,
        items: [],
        models: [],
        commands: [],
        forkTargets: [],
        stats: undefined,
        contextBreakdown: undefined,
        uiWidgets: [],
        historyLoaded: false,
        version: 0
      }
      changed = true
    }
    // Keep `historyFirstVisibleTurn` across LRU item eviction so returning
    // to an older conversation restores the reader's expanded history slice.
    clearViewState(key, { preserveHistoryWindow: true })
    liveStatsAt.delete(key)
    liveStatsEpoch.delete(key)
    for (const attempt of modelRestoreAttempts) {
      if (attempt.startsWith(`${key}:`)) modelRestoreAttempts.delete(attempt)
    }
    forgetSessionLru(key)
  }

  return changed ? nextThreads : threads
}

function threadKey(key: string): string {
  return threadAliases.get(key) ?? key
}

function setThreadAlias(alias: string, target: string): void {
  const previous = threadAliases.get(alias)
  if (previous === target) return
  if (previous) {
    const previousAliases = threadAliasesByTarget.get(previous)
    previousAliases?.delete(alias)
    if (previousAliases?.size === 0) threadAliasesByTarget.delete(previous)
  }
  threadAliases.set(alias, target)
  const targetAliases = threadAliasesByTarget.get(target) ?? new Set<string>()
  targetAliases.add(alias)
  threadAliasesByTarget.set(target, targetAliases)
}

function clearThreadAliasesForTarget(target: string): string[] {
  const pending = [target]
  const cleared = new Set<string>()
  while (pending.length > 0) {
    const current = pending.pop()!
    if (cleared.has(current)) continue
    cleared.add(current)
    const aliases = threadAliasesByTarget.get(current)
    threadAliasesByTarget.delete(current)
    if (!aliases) continue
    for (const alias of aliases) {
      if (threadAliases.get(alias) !== current) continue
      threadAliases.delete(alias)
      pending.push(alias)
    }
  }
  cleared.delete(target)
  return [...cleared]
}

function isCurrentStateRefresh(key: string, request: number): boolean {
  return refreshStateRequests.get(threadKey(key)) === request
}

function stopPrewarmOnlyRuntime(sessionKey: string | undefined): void {
  if (!sessionKey) return
  const key = threadKey(sessionKey)
  const wasPrewarmOnly = prewarmOnlyRuntimes.delete(sessionKey)
  const wasResolvedPrewarmOnly = prewarmOnlyRuntimes.delete(key)
  if (!wasPrewarmOnly && !wasResolvedPrewarmOnly) return
  void window.pi.runtime.stop(key).catch(() => {})
}

function cancelScheduledPrewarm(): void {
  if (scheduledPrewarmTimer !== null) globalThis.clearTimeout(scheduledPrewarmTimer)
  scheduledPrewarmTimer = null
  scheduledPrewarmKey = null
}

function cancelScheduledSidePrewarm(): void {
  if (scheduledSidePrewarmTimer !== null) globalThis.clearTimeout(scheduledSidePrewarmTimer)
  scheduledSidePrewarmTimer = null
  scheduledSidePrewarmKey = null
}

/**
 * Start Pi for the conversation that is already on screen, once it has stayed
 * there long enough to be the one the reader is about to type into.
 *
 * Opening a conversation used to wait for the first prompt, so a cold session
 * paid Pi's whole start-up before the model could be asked anything. The
 * process is speculative: it carries the prewarm mark, so moving the view on
 * stops it again unless a run has taken it over.
 *
 * A new chat is warmed at once. It is the box the reader is about to type in,
 * and its start is the whole cost of the first prompt — a chat that waited for
 * the send paid Pi's boot while the reader watched. Warming a draft is safe:
 * Pi announces the JSONL path it would write but creates nothing until the
 * first message, and a speculative start never binds the draft to that path
 * (`adoptAnnouncedFile` in the supervisor), so an unused chat leaves no empty
 * conversation on disk and keeps no key nobody can reopen.
 */
function schedulePrewarm(sessionKey: string | undefined, messageCount: number): void {
  cancelScheduledPrewarm()
  if (!sessionKey) return
  const newChat = sessionKey.startsWith('draft:')
  // An empty saved session is nothing to warm: Pi would reopen it only to sit
  // on a blank conversation. A new chat has no file at all yet, which is the
  // case this exists for.
  if (!newChat && messageCount <= 0) return
  scheduledPrewarmKey = sessionKey
  scheduledPrewarmTimer = globalThis.setTimeout(() => {
    scheduledPrewarmTimer = null
    const key = scheduledPrewarmKey
    scheduledPrewarmKey = null
    if (!key) return
    const state = useAppStore.getState()
    if (viewKeyOf(state) !== key) return
    if (state.threads[key]?.isStreaming || state.threads[key]?.run.settled === false) return
    state.prewarmRuntime(key)
  }, newChat ? NEW_CHAT_PREWARM_DELAY_MS : PREWARM_DELAY_MS)
  // Node's timer object has unref; a browser's numeric handle does not. Tests
  // run the store in Node, and a pending speculative start must not hold that
  // process open after the last assertion.
  ;(scheduledPrewarmTimer as unknown as { unref?: () => void }).unref?.()
}

/**
 * Speculatively warm a persisted Side Chat session while the Side Chat drawer
 * stays open on screen. Draft Side Chats (`draft:side:...`) are never prewarmed
 * so opening an unused Side Chat never writes an empty file on disk.
 */
function scheduleSidePrewarm(sessionKey: string | undefined, messageCount: number): void {
  cancelScheduledSidePrewarm()
  if (!sessionKey || sessionKey.startsWith('draft:')) return
  if (messageCount <= 0) return
  scheduledSidePrewarmKey = sessionKey
  scheduledSidePrewarmTimer = globalThis.setTimeout(() => {
    scheduledSidePrewarmTimer = null
    const key = scheduledSidePrewarmKey
    scheduledSidePrewarmKey = null
    if (!key) return
    const state = useAppStore.getState()
    if (!state.sideChatOpen || state.deskPage !== null) return
    const activeSide = state.sideSessionKey ? threadKey(state.sideSessionKey) : ''
    if (activeSide !== threadKey(key)) return
    if (state.threads[key]?.isStreaming || state.threads[key]?.run.settled === false) return
    state.prewarmRuntime(key)
  }, PREWARM_DELAY_MS)
  ;(scheduledSidePrewarmTimer as unknown as { unref?: () => void }).unref?.()
}

/** True when the folder is one of the project's folders, primary or secondary. */
function workspaceHasFolder(workspace: Pick<Workspace, 'path' | 'folders'>, folder: string): boolean {
  return [workspace.path, ...(workspace.folders ?? [])].some(
    (candidate) => Boolean(candidate && candidate.trim()) && samePath(candidate, folder)
  )
}

/**
 * The project that owns a folder, by the same rule the main process uses for
 * trust: a primary `path` claim outranks a secondary one, so a folder named by
 * two projects resolves to one owner instead of to whichever row comes first.
 */
function workspaceOwningFolder(
  workspaces: readonly Workspace[],
  folder: string
): Workspace | undefined {
  const primary = workspaces.find((workspace) => samePath(workspace.path, folder))
  if (primary) return primary
  return workspaces.find((workspace) => workspaceHasFolder(workspace, folder))
}

/**
 * The project a conversation belongs to.
 *
 * Opening a conversation is also a project change: the transcript, the Git
 * panel and the next new chat all belong to the folder that conversation runs
 * in. Resolve it here, synchronously, so the view and the project move in one
 * commit instead of waiting for the settings write to come back.
 */
function workspaceOfSession(
  state: Pick<AppStore, 'workspace' | 'settings' | 'info'>,
  session: Pick<SessionMeta, 'cwd' | 'id'>
): Workspace | undefined {
  if (!session.cwd) return undefined
  // A chat that uses no project runs in the app's own chats folder, which is
  // not a project. Registering it — which this function does for any folder a
  // conversation runs in — put a "chats" folder above the real projects; the
  // conversation is projectless, so it hands back nothing.
  const projectless = state.info?.projectlessRoot
  if (projectless && samePath(projectless, session.cwd)) return undefined
  // A conversation in a secondary folder of a project is that project's
  // conversation. Matching `path` alone synthesized a `session-*` project for
  // the folder, so opening the conversation registered a second project beside
  // the one it already belonged to.
  const candidates =
    state.workspace && !state.settings.workspaces.some((workspace) => workspace.id === state.workspace?.id)
      ? [state.workspace, ...state.settings.workspaces]
      : state.settings.workspaces
  const known = workspaceOwningFolder(candidates, session.cwd)
  if (known) return known
  return {
    id: `session-${session.id.slice(0, 8)}`,
    path: session.cwd,
    name: session.cwd.split(/[\\/]/).filter(Boolean).pop() ?? session.cwd,
    lastOpenedAt: Date.now()
  }
}

/**
 * What `activeWorkspaceId` — and, for a folder the app has not registered yet,
 * `workspaces` — has to say after the conversation in `session` was opened.
 *
 * `null` means the store already agrees, so no write is queued: reading and
 * writing settings take the same inter-process lock, and clicking between
 * conversations inside the project already on screen must not ask for it.
 */
function projectSettingsPatch(
  state: Pick<AppStore, 'workspace' | 'settings'>,
  session: Pick<SessionMeta, 'cwd'>,
  selected: Workspace | undefined
): { value: Partial<AppSettings>; baseline?: SettingsPatchBaseline } | null {
  if (!session.cwd || !selected) {
    return state.settings.activeWorkspaceId === null && !state.workspace
      ? null
      : { value: { activeWorkspaceId: null } }
  }
  const workspaces = state.settings.workspaces
  // The project on screen that settings does not know is a new claim on the
  // folder, so it is registered — but one that settings knows is not written
  // again: a conversation in a secondary folder already has a project, and
  // registering the folder as a new one would put two rows in the sidebar for
  // one folder.
  const registered = workspaces.some((workspace) => workspace.id === selected.id)
  if (!registered) {
    return {
      value: { workspaces: [...workspaces, selected], activeWorkspaceId: selected.id },
      baseline: { workspaces }
    }
  }
  const known = workspaceOwningFolder(workspaces, session.cwd) ?? selected
  return state.settings.activeWorkspaceId === known.id
    ? null
    : { value: { activeWorkspaceId: known.id } }
}

/** The name a project is shown with, for a folder the user has not opened yet. */
function projectNameOf(state: AppStore, path: string | null): string {
  if (path === null) return 'Work without a project'
  const known = collectProjects(
    state.settings.workspaces,
    state.sessions,
    state.settings.hiddenProjects,
    state.settings.projectOrder
  ).find((project) => samePath(project.path, path))
  return known?.name ?? basename(path) ?? path
}

/**
 * Send a Pi command with the view that asked for it.
 *
 * The hint is not part of the RPC record. `uiSessionId` is the JSONL path the
 * sidebar is showing, which is not Pi's `sessionId`.
 */
function tracedRpc<T>(
  uiSessionId: string | undefined,
  command: string,
  payload?: Record<string, unknown>,
  timeoutMs?: number,
  sourceAction?: string
): Promise<T> {
  return window.pi.runtime.request<T>(
    command,
    payload,
    timeoutMs,
    {
      sourceAction: sourceAction ?? command,
      uiSessionId
    },
    uiSessionId
  )
}

const skillCommandRequests = new Map<string, Promise<void>>()

/**
 * The armed worktree switch becomes a folder only when a session starts.
 *
 * A conversation that already has a prompt keeps its current checkout. The
 * first prompt of an empty one is the start: create the sibling worktree,
 * switch to it, then let `send` continue in that folder.
 */
async function createWorktreeForSessionStart(get: GetState, source: string): Promise<string | undefined> {
  const state = get()
  const epoch = workspaceEpoch
  state.setPendingWorktree(false)
  let target: string
  try {
    const listed = await window.pi.git.branches(source)
    if (epoch !== workspaceEpoch) return
    const taken = [
      ...(listed?.branches ?? []).map((branch) => branch.name),
      ...(listed?.worktrees ?? []).flatMap((worktree) => (worktree.branch ? [worktree.branch] : []))
    ]
    const name = nextWorktreeBranch(listed?.current ?? state.git?.branch, taken)
    const result = await window.pi.git.addWorktree('', name, true, source)
    if (!result.ok || !result.path) throw new Error(result.error ?? 'Could not add the worktree')
    target = result.path
  } catch (error) {
    if (epoch === workspaceEpoch) {
      get().setPendingWorktree(true)
      get().showToast(messageOf(error), 'error')
    }
    return
  }

  get().showToast(
    translate('Worktree created at {path}', get().settings.language ?? 'en').replace('{path}', () => target)
  )
  if (epoch !== workspaceEpoch) return
  try {
    return await get().switchProject(target, { allowWhileRunning: true })
  } catch (error) {
    get().showToast(
      translate('Could not open the new worktree ({message})', get().settings.language ?? 'en')
        .replace('{message}', () => messageOf(error)),
      'error'
    )
    return
  }
}

interface ThreadMetaDigest {
  isStreaming: boolean
  notice: SessionNotice | undefined
  pendingUiCount: number
  pendingUiHeadId: string | undefined
  firstPrompt: string
  firstPromptIndex: number
  itemsRef: readonly ThreadItem[]
  sessionFile: string | undefined
  sessionName: string | undefined
}

const threadMetaDigests = new WeakMap<SessionThread, ThreadMetaDigest>()

function threadFirstPrompt(
  items: readonly ThreadItem[],
  previous?: ThreadMetaDigest
): { text: string; index: number } {
  if (
    previous &&
    previous.firstPromptIndex >= 0 &&
    items.length > previous.firstPromptIndex &&
    items[previous.firstPromptIndex] === previous.itemsRef[previous.firstPromptIndex]
  ) {
    if (previous.firstPromptIndex === 0) {
      return { text: previous.firstPrompt, index: 0 }
    }
    const diff = changedThreadItemsFrom(items as ThreadItem[], previous.itemsRef as ThreadItem[])
    if (diff !== undefined && diff > previous.firstPromptIndex) {
      return { text: previous.firstPrompt, index: previous.firstPromptIndex }
    }
  }
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item.kind === 'user' && item.text.trim()) {
      return { text: item.text, index }
    }
  }
  return { text: '', index: -1 }
}

function digestOfThread(thread: SessionThread, previousThread?: SessionThread): ThreadMetaDigest {
  const cached = threadMetaDigests.get(thread)
  if (cached) return cached
  const prevDigest = previousThread ? threadMetaDigests.get(previousThread) : undefined
  const firstPrompt =
    prevDigest && prevDigest.itemsRef === thread.items
      ? { text: prevDigest.firstPrompt, index: prevDigest.firstPromptIndex }
      : threadFirstPrompt(thread.items, prevDigest)
  const pendingDialogs = pendingDialogsFor(thread)
  const digest: ThreadMetaDigest = {
    isStreaming: thread.isStreaming,
    notice: thread.notice,
    pendingUiCount: pendingDialogs.length,
    pendingUiHeadId: pendingDialogs[0]?.id,
    firstPrompt: firstPrompt.text,
    firstPromptIndex: firstPrompt.index,
    itemsRef: thread.items,
    sessionFile: thread.piState?.sessionFile,
    sessionName: thread.piState?.sessionName
  }
  threadMetaDigests.set(thread, digest)
  return digest
}

function hasThreadsMetaChange(
  prevThreads: Readonly<Record<string, SessionThread>>,
  nextThreads: Readonly<Record<string, SessionThread>>
): boolean {
  if (prevThreads === nextThreads) return false
  let prevMainCount = 0
  for (const key in prevThreads) {
    if (!isSideSessionKey(key)) prevMainCount += 1
  }
  let nextMainCount = 0
  for (const key in nextThreads) {
    const nextThread = nextThreads[key]
    if (isSideSessionKey(key)) {
      const prevThread = prevThreads[key]
      const prevDigest = prevThread ? digestOfThread(prevThread) : undefined
      const nextDigest = digestOfThread(nextThread, prevThread)
      if (
        (prevDigest?.pendingUiCount ?? 0) !== nextDigest.pendingUiCount ||
        prevDigest?.pendingUiHeadId !== nextDigest.pendingUiHeadId
      ) {
        return true
      }
      continue
    }
    nextMainCount += 1
    if (!(key in prevThreads)) return true
    const prevThread = prevThreads[key]
    if (prevThread === nextThread) continue
    const prevDigest = digestOfThread(prevThread)
    const nextDigest = digestOfThread(nextThread, prevThread)
    if (
      prevDigest.isStreaming !== nextDigest.isStreaming ||
      prevDigest.notice !== nextDigest.notice ||
      prevDigest.pendingUiCount !== nextDigest.pendingUiCount ||
      prevDigest.pendingUiHeadId !== nextDigest.pendingUiHeadId ||
      prevDigest.firstPrompt !== nextDigest.firstPrompt ||
      prevDigest.sessionFile !== nextDigest.sessionFile ||
      prevDigest.sessionName !== nextDigest.sessionName
    ) {
      return true
    }
  }
  if (prevMainCount !== nextMainCount) return true
  for (const key in prevThreads) {
    if (!isSideSessionKey(key)) continue
    if (key in nextThreads) continue
    if (digestOfThread(prevThreads[key]).pendingUiCount > 0) return true
  }
  return false
}

/**
 * Whether an item's arrival, departure, lifecycle, or structured details moved.
 *
 * Pure streaming output updates (`tool.progress` and inline `bash.output`) are
 * tracked separately via `activeToolProgressRevision` so high-frequency stdout
 * chunks do not wake UsageBar, TaskPanel, InspectorPanel, SwarmPanel, or
 * ResourceManager. Subagent/swarm progress mutates `details`, so those still
 * bump `activeToolsRevision`.
 */
function workItemChanged(prev: ThreadItem | undefined, next: ThreadItem | undefined): boolean {
  // A row appearing or going away is only work if it is a tool call or an
  // inline command; a user prompt or an answer is the transcript's business.
  if (!prev || !next) {
    return [prev?.kind, next?.kind].some((kind) => kind === 'tool' || kind === 'bash')
  }
  if (prev === next) return false
  if (prev.kind === 'tool' || next.kind === 'tool') {
    if (prev.kind !== 'tool' || next.kind !== 'tool') return true
    return (
      prev.id !== next.id ||
      prev.toolCallId !== next.toolCallId ||
      prev.toolName !== next.toolName ||
      prev.status !== next.status ||
      prev.args !== next.args ||
      prev.result !== next.result ||
      prev.details !== next.details ||
      prev.isError !== next.isError ||
      prev.durationMs !== next.durationMs ||
      prev.exitCode !== next.exitCode ||
      prev.interrupted !== next.interrupted ||
      prev.resultTruncated !== next.resultTruncated ||
      prev.resultChars !== next.resultChars ||
      prev.resultLoading !== next.resultLoading ||
      prev.resultLoadFailed !== next.resultLoadFailed ||
      prev.detailsTruncated !== next.detailsTruncated ||
      prev.startedAt !== next.startedAt ||
      prev.finishedAt !== next.finishedAt ||
      prev.timestamp !== next.timestamp ||
      prev.runId !== next.runId
    )
  }
  if (prev.kind !== 'bash' || next.kind !== 'bash') return false
  return (
    prev.exitCode !== next.exitCode ||
    prev.cancelled !== next.cancelled ||
    prev.truncated !== next.truncated ||
    prev.startedAt !== next.startedAt ||
    prev.finishedAt !== next.finishedAt ||
    prev.excludeFromContext !== next.excludeFromContext
  )
}

function workItemProgressChanged(prev: ThreadItem | undefined, next: ThreadItem | undefined): boolean {
  if (prev === next) return false
  if (workItemChanged(prev, next)) return true
  if (!prev || !next) return false
  if (prev.kind === 'tool' && next.kind === 'tool') return prev.progress !== next.progress
  if (prev.kind === 'bash' && next.kind === 'bash') return prev.output !== next.output
  return false
}

export function hasToolItemChange(
  prevItems: readonly ThreadItem[],
  nextItems: readonly ThreadItem[]
): boolean {
  if (prevItems === nextItems) return false
  const firstDiff = changedThreadItemsFrom(nextItems as ThreadItem[], prevItems as ThreadItem[])
  if (firstDiff !== undefined) {
    const end = Math.max(prevItems.length, nextItems.length)
    for (let index = firstDiff; index < end; index += 1) {
      if (workItemChanged(prevItems[index], nextItems[index])) return true
    }
    return false
  }
  const end = Math.min(prevItems.length, nextItems.length)
  for (let index = 0; index < end; index += 1) {
    if (workItemChanged(prevItems[index], nextItems[index])) return true
  }
  return prevItems.length !== nextItems.length
}

export function hasToolProgressChange(
  prevItems: readonly ThreadItem[],
  nextItems: readonly ThreadItem[]
): boolean {
  if (prevItems === nextItems) return false
  const firstDiff = changedThreadItemsFrom(nextItems as ThreadItem[], prevItems as ThreadItem[])
  if (firstDiff !== undefined) {
    const end = Math.max(prevItems.length, nextItems.length)
    for (let index = firstDiff; index < end; index += 1) {
      if (workItemProgressChanged(prevItems[index], nextItems[index])) return true
    }
    return false
  }
  const end = Math.min(prevItems.length, nextItems.length)
  for (let index = 0; index < end; index += 1) {
    if (workItemProgressChanged(prevItems[index], nextItems[index])) return true
  }
  return prevItems.length !== nextItems.length
}

function hasThreadsToolsChange(
  prevThreads: Readonly<Record<string, SessionThread>>,
  nextThreads: Readonly<Record<string, SessionThread>>
): boolean {
  if (prevThreads === nextThreads) return false
  let prevMainCount = 0
  for (const key in prevThreads) {
    if (!isSideSessionKey(key)) prevMainCount += 1
  }
  let nextMainCount = 0
  for (const key in nextThreads) {
    if (isSideSessionKey(key)) continue
    nextMainCount += 1
    if (!(key in prevThreads)) return true
    const prevThread = prevThreads[key]
    const nextThread = nextThreads[key]
    if (prevThread === nextThread || prevThread.items === nextThread.items) continue
    if (hasToolItemChange(prevThread.items, nextThread.items)) return true
  }
  return prevMainCount !== nextMainCount
}

function hasThreadsToolProgressChange(
  prevThreads: Readonly<Record<string, SessionThread>>,
  nextThreads: Readonly<Record<string, SessionThread>>
): boolean {
  if (prevThreads === nextThreads) return false
  let prevMainCount = 0
  for (const key in prevThreads) {
    if (!isSideSessionKey(key)) prevMainCount += 1
  }
  let nextMainCount = 0
  for (const key in nextThreads) {
    if (isSideSessionKey(key)) continue
    nextMainCount += 1
    if (!(key in prevThreads)) return true
    const prevThread = prevThreads[key]
    const nextThread = nextThreads[key]
    if (prevThread === nextThread || prevThread.items === nextThread.items) continue
    if (hasToolProgressChange(prevThread.items, nextThread.items)) return true
  }
  return prevMainCount !== nextMainCount
}

interface RevisionOptions {
  activeThreadHydrated?: boolean
  toolChangedHint?: boolean
  toolProgressChangedHint?: boolean
  sideThreadHydrated?: boolean
  sideToolChangedHint?: boolean
}

function withRevisions(
  prev: AppStore,
  patch: Partial<AppStore>,
  options?: RevisionOptions
): Partial<AppStore> {
  if (!patch || patch === prev) return patch
  let hasKey = false
  for (const _key in patch) {
    hasKey = true
    break
  }
  if (!hasKey && !options?.activeThreadHydrated && !options?.sideThreadHydrated) return prev
  const bumpMeta =
    'threads' in patch && patch.threads !== undefined && hasThreadsMetaChange(prev.threads, patch.threads)

  const nextActiveFile = 'activeSessionFile' in patch ? patch.activeSessionFile : prev.activeSessionFile
  const nextDraftId = 'draftId' in patch ? patch.draftId : prev.draftId
  const prevViewKey = viewKeyOf(prev)
  const nextViewKey = viewKeyOf({ activeSessionFile: nextActiveFile, draftId: nextDraftId })
  const viewChanged = prevViewKey !== nextViewKey

  let bumpTools = viewChanged || Boolean(options?.activeThreadHydrated)
  if (!bumpTools && 'items' in patch && patch.items !== undefined && patch.items !== prev.items) {
    bumpTools =
      options?.toolChangedHint !== undefined
        ? options.toolChangedHint
        : hasToolItemChange(prev.items, patch.items)
  }

  let bumpToolProgress = bumpTools
  if (!bumpToolProgress && 'items' in patch && patch.items !== undefined && patch.items !== prev.items) {
    bumpToolProgress =
      options?.toolProgressChangedHint !== undefined
        ? options.toolProgressChangedHint
        : hasToolProgressChange(prev.items, patch.items)
  }

  const bumpThreadsTools =
    bumpTools ||
    ('threads' in patch &&
      patch.threads !== undefined &&
      hasThreadsToolsChange(prev.threads, patch.threads))

  const bumpThreadsToolProgress =
    bumpThreadsTools ||
    bumpToolProgress ||
    ('threads' in patch &&
      patch.threads !== undefined &&
      hasThreadsToolProgressChange(prev.threads, patch.threads))

  const prevSideRaw = prev.sideSessionKey
  const nextSideRaw = 'sideSessionKey' in patch ? patch.sideSessionKey : prev.sideSessionKey
  const prevSideKey = prevSideRaw ? threadKey(prevSideRaw) : ''
  const nextSideKey = nextSideRaw ? threadKey(nextSideRaw) : ''
  let bumpSideTools = prevSideKey !== nextSideKey || Boolean(options?.sideThreadHydrated)
  if (!bumpSideTools && nextSideKey && 'threads' in patch && patch.threads !== undefined) {
    const prevSideItems = prev.threads[nextSideKey]?.items
    const nextSideItems = patch.threads[nextSideKey]?.items
    if (nextSideItems !== prevSideItems) {
      bumpSideTools =
        options?.sideToolChangedHint !== undefined
          ? options.sideToolChangedHint
          : hasToolItemChange(prevSideItems ?? [], nextSideItems ?? [])
    }
  }

  if (
    !bumpMeta &&
    !bumpTools &&
    !bumpThreadsTools &&
    !bumpToolProgress &&
    !bumpThreadsToolProgress &&
    !bumpSideTools
  ) {
    return patch
  }
  return {
    ...patch,
    ...(bumpMeta ? { threadsMetaVersion: prev.threadsMetaVersion + 1 } : {}),
    ...(bumpTools ? { activeToolsRevision: prev.activeToolsRevision + 1 } : {}),
    ...(bumpThreadsTools ? { threadsToolsRevision: prev.threadsToolsRevision + 1 } : {}),
    ...(bumpToolProgress ? { activeToolProgressRevision: prev.activeToolProgressRevision + 1 } : {}),
    ...(bumpThreadsToolProgress
      ? { threadsToolProgressRevision: prev.threadsToolProgressRevision + 1 }
      : {}),
    ...(bumpSideTools ? { sideToolsRevision: prev.sideToolsRevision + 1 } : {})
  }
}

/**
 * The draft a new chat opens with.
 *
 * A chat Pi has never written has no row in the sidebar: its unsent text is
 * reachable only through the project's `lastDraftKeys` pointer. Minting a fresh
 * id moved that pointer and left the prompt behind, so New chat (and `Ctrl+N`)
 * in a chat the reader was still composing discarded it without a word. A new
 * chat therefore keeps the project's draft while it still holds unsent work,
 * and mints a fresh id only when there is nothing to carry.
 *
 * New chat on the blank new chat that is already on screen is that same chat.
 * Minting a second empty id for it used to be invisible — and then it was not:
 * the app opens on a new chat and warms its Pi at once, so a New chat click in
 * the first seconds threw away the very process that was warming the box, and
 * the first prompt paid the whole start-up after all. A blank chat that failed
 * is the exception: New chat is how the reader leaves it, so it mints.
 */
function newChatDraft(state: AppStore): string {
  const remembered = readCachedLastDraftKeys()[draftWorkspaceKey(state.workspace)]
  if (!remembered || isSideSessionKey(remembered) || threadKey(remembered) !== remembered) return mintDraft()
  const thread = state.threads[remembered]
  // A pointer that crossed projects must not reopen: the remembered draft's
  // thread keeps the folder it was started in, so a new chat under this project
  // would begin in the other project's folder and send its prompt there. Mint
  // instead — the other draft keeps its own pointer and its own text.
  if (!storeDraftBelongsToProject(state, thread?.status.cwd, state.workspace?.path)) return mintDraft()
  // A draft a run already owns is a conversation on its way to disk: it keeps
  // its own text and its own key, and a new chat must not reopen it.
  if (thread && hasThreadWork(thread)) return mintDraft()
  if (state.draftId === remembered) {
    // Keeping the blank new chat also keeps the Pi warming it — unless that
    // chat is sitting on a failure the reader is asking to leave behind.
    const failed = Boolean(thread?.error || thread?.retry) || thread?.status.phase === 'error'
    if (!failed) return remembered
    return mintDraft()
  }
  const candidate = state.drafts[remembered]
  if (!composerDraftHasContent(candidate)) return mintDraft()
  return remembered
}

export const useAppStore = create<AppStore>((rawSet, get) => {
  const commit = (
    partial: Partial<AppStore> | ((state: AppStore) => Partial<AppStore>),
    options?: RevisionOptions
  ): void => {
    rawSet((state) => withRevisions(state, typeof partial === 'function' ? partial(state) : partial, options))
  }
  const set: SetState = (partial, options) => commit(partial, options)
  return {
  settings: DEFAULT_SETTINGS,
  sessions: [],
  status: { phase: 'stopped' },
  timingRevision: 0,
  gitReadAt: 0,
  pullRequestReadAt: 0,
  sessionPullRequests: {},
  createdPullRequestReadings: {},
  sessionPullRequestsReadAt: 0,
  agentMode: 'default',
  isStreaming: false,
  models: [],
  catalogModels: [],
  catalogLoaded: false,
  disabledModelSpecs: [],
  thinkingLevels: [],
  commands: APP_COMMANDS,
  items: [],
  pendingWorktree: false,
  setPendingWorktree: (armed) => set({ pendingWorktree: armed }),
  threads: {},
  threadsMetaVersion: 0,
  activeToolsRevision: 0,
  threadsToolsRevision: 0,
  activeToolProgressRevision: 0,
  threadsToolProgressRevision: 0,
  sideToolsRevision: 0,
  sideChatOpen: false,
  sideNotices: {},
  sideByMainKey: {},
  sideParentByKey: {},
  sideModelOverrides: {},
  sideThinkingOverrides: {},
  sideQuotes: {},
  hydratingSessions: {},
  composerTexts: {},
  composerInserts: {},
  setSideChatOpen: (open) => {
    const current = get()
    if (!open) {
      cancelScheduledSidePrewarm()
      stopPrewarmOnlyRuntime(current.sideSessionKey)
      if (!current.sideChatOpen) return
      set({ sideChatOpen: false })
      return
    }
    const mainRaw = viewKeyOf(current)
    const mainKey = mainRaw ? threadKey(mainRaw) : ''
    const knownRaw = (mainKey ? current.sideByMainKey[mainKey] : undefined) ?? current.sideSessionKey
    const canonicalSide = knownRaw ? threadKey(knownRaw) : undefined
    const hasSideNotice = Boolean(canonicalSide && canonicalSide in current.sideNotices)
    const sideThread = canonicalSide ? current.threads[canonicalSide] : undefined
    set((state) => {
      let nextSideNotices = state.sideNotices
      if (canonicalSide && canonicalSide in state.sideNotices && state.deskPage === null) {
        nextSideNotices = { ...state.sideNotices }
        delete nextSideNotices[canonicalSide]
      }
      let nextThreads = state.threads
      if (canonicalSide && state.threads[canonicalSide]?.notice && state.deskPage === null) {
        nextThreads = {
          ...state.threads,
          [canonicalSide]: { ...state.threads[canonicalSide], notice: undefined }
        }
      }
      return {
        sideChatOpen: true,
        ...(canonicalSide ? { sideSessionKey: canonicalSide } : {}),
        ...(nextSideNotices !== state.sideNotices ? { sideNotices: nextSideNotices } : {}),
        ...(nextThreads !== state.threads ? { threads: nextThreads } : {})
      }
    })
    if (canonicalSide && !canonicalSide.startsWith('draft:') && sideThread?.items.length) {
      scheduleSidePrewarm(canonicalSide, sideThread.items.length)
    }
    if (!hasSideNotice || !canonicalSide || !sideThread) {
      void get().ensureSideChatForActiveMain()
    } else if (!canonicalSide.startsWith('draft:') && needsSessionHydration(canonicalSide, sideThread)) {
      void get().hydrateSession(canonicalSide, 'side')
    }
  },
  sessionNotices: loadSessionNotices(),
  createdPullRequests: loadCreatedPullRequests(),
  rememberSessionNotice: (file, notice) => {
    const key = threadKey(file)
    if (!key || key.startsWith('draft:') || isSideKeyInState(key, get())) return
    if (get().sessionNotices[key] === notice) return
    const sessionNotices = { ...get().sessionNotices, [key]: notice }
    saveSessionNotices(sessionNotices)
    set({ sessionNotices })
  },
  forgetSessionNotice: (file) => {
    const key = threadKey(file)
    if (!key || !(key in get().sessionNotices)) return
    const sessionNotices = { ...get().sessionNotices }
    delete sessionNotices[key]
    saveSessionNotices(sessionNotices)
    set({ sessionNotices })
  },
  drafts: {},
  promptPrediction: undefined,
  updateDraft: (sessionKey, updater) => {
    const key = threadKey(sessionKey.trim())
    if (!key) return
    set((state) => {
      // The reader touching this conversation's draft — typing, attaching a
      // file, recalling an edit — ends the suggestion for it, including a guess
      // the model is still producing. A suggestion describes an untouched box.
      const cancelsPrediction =
        state.promptPrediction?.key === key || promptPredictionPendingKey === key
      if (cancelsPrediction) {
        promptPredictionRequestSequence += 1
        if (promptPredictionPendingKey === key) promptPredictionPendingKey = ''
      }
      const cleared = cancelsPrediction && state.promptPrediction
        ? { promptPrediction: undefined }
        : {}
      const previous = editableComposerDraft(state, key) ?? { text: '', images: [] }
      const nextDraft = typeof updater === 'function'
        ? updater(previous)
        : { ...previous, ...updater }
      const empty =
        !nextDraft.text &&
        !nextDraft.command &&
        !nextDraft.use &&
        !nextDraft.image &&
        nextDraft.images.length === 0 &&
        (nextDraft.files?.length ?? 0) === 0 &&
        (!nextDraft.pastedRefs || Object.keys(nextDraft.pastedRefs).length === 0) &&
        (!nextDraft.history || nextDraft.history.length === 0)
      if (empty) {
        if (!(key in state.drafts)) return Object.keys(cleared).length ? cleared : state
        const drafts = dropPromotedDraft(state, key, { ...state.drafts } as Record<string, ComposerDraft>)
        delete drafts[key]
        persistDraftSnapshot(state, drafts, undefined, { debounce: true })
        return { ...cleared, drafts }
      }
      const { [key]: _previous, ...rest } = state.drafts
      const pruned = pruneComposerDrafts({
        ...rest,
        [key]: nextDraft
      })
      const drafts = composerDraftHasContent(nextDraft)
        ? mirrorPromotedDraft(key, nextDraft, pruned)
        : dropPromotedDraft(state, key, pruned)
      persistDraftSnapshot(state, drafts, undefined, { debounce: true })
      return { ...cleared, drafts }
    })
  },
  clearDraft: (sessionKey) => {
    const key = threadKey(sessionKey.trim())
    if (!key) return
    set((state) => {
      if (!(key in state.drafts)) {
        flushPendingDraftWrite()
        return state
      }
      const drafts = dropPromotedDraft(state, key, { ...state.drafts })
      delete drafts[key]
      persistDraftSnapshot(state, drafts)
      return { drafts }
    })
  },
  async requestPromptPrediction(sessionKey) {
    const key = threadKey(sessionKey.trim())
    if (!key || key.startsWith('draft:')) return
    const initial = get()
    if (initial.settings.promptPrediction !== true) return
    // The reader already has something to send; a guess would be spent on a
    // box that is not empty and then dropped.
    if (!composerDraftAcceptsPrediction(initial.drafts[key])) return
    if (initial.submittingDrafts[composerClientKey(initial, key)]) return
    const sequence = ++promptPredictionRequestSequence
    promptPredictionPendingKey = key
    if (initial.promptPrediction) set({ promptPrediction: undefined })
    try {
      const text = await window.pi.predictions.suggest(key)
      if (promptPredictionPendingKey === key) promptPredictionPendingKey = ''
      if (!text || sequence !== promptPredictionRequestSequence) return
      const state = get()
      if (threadKey(viewKeyOf(state)) !== key) return
      if (!composerDraftAcceptsPrediction(state.drafts[key])) return
      if (state.submittingDrafts[composerClientKey(state, key)]) return
      set({ promptPrediction: { key, text } })
    } catch {
      if (promptPredictionPendingKey === key) promptPredictionPendingKey = ''
    }
  },
  clearPromptPrediction(sessionKey) {
    const key = sessionKey ? threadKey(sessionKey.trim()) : ''
    const current = get().promptPrediction
    const matchesCurrent = Boolean(current && (!key || current.key === key))
    const matchesPending = !key || promptPredictionPendingKey === key
    if (!matchesCurrent && !matchesPending) return
    if (matchesPending) {
      promptPredictionRequestSequence += 1
      promptPredictionPendingKey = ''
    }
    if (matchesCurrent) set({ promptPrediction: undefined })
  },
  queue: { steering: [], followUp: [] },
  clientKey: '',
  submitSeq: 0,
  uiRequests: [],
  deskPage: null,
  setDeskPage: (deskPage) => {
    if (deskPage !== null) {
      cancelScheduledSidePrewarm()
      stopPrewarmOnlyRuntime(get().sideSessionKey)
    }
    set((state) => {
      if (deskPage !== null) return { deskPage }
      const key = viewKeyOf(state)
      const current = key ? state.threads[key] : undefined
      const canonical = key ? threadKey(key) : ''
      const hasPersistedNotice = Boolean(canonical && canonical in state.sessionNotices)
      const sideCanonical = state.sideChatOpen && state.sideSessionKey ? threadKey(state.sideSessionKey) : ''
      const sideThread = sideCanonical ? state.threads[sideCanonical] : undefined
      const hasSideNotice = Boolean(sideCanonical && sideCanonical in state.sideNotices)
      if (
        !current?.notice &&
        !state.notice &&
        !hasPersistedNotice &&
        !sideThread?.notice &&
        !hasSideNotice
      ) {
        return { deskPage: null }
      }
      let nextNotices = state.sessionNotices
      if (hasPersistedNotice && canonical) {
        nextNotices = { ...state.sessionNotices }
        delete nextNotices[canonical]
        saveSessionNotices(nextNotices)
      }
      let nextSideNotices = state.sideNotices
      if (hasSideNotice && sideCanonical) {
        nextSideNotices = { ...state.sideNotices }
        delete nextSideNotices[sideCanonical]
      }
      let nextThreads = state.threads
      if (current?.notice && key) {
        nextThreads = { ...nextThreads, [key]: { ...current, notice: undefined } }
      }
      if (sideThread?.notice && sideCanonical) {
        nextThreads = { ...nextThreads, [sideCanonical]: { ...sideThread, notice: undefined } }
      }
      return {
        deskPage: null,
        notice: undefined,
        ...(hasPersistedNotice ? { sessionNotices: nextNotices } : {}),
        ...(hasSideNotice ? { sideNotices: nextSideNotices } : {}),
        ...(nextThreads !== state.threads ? { threads: nextThreads } : {})
      }
    })
  },
  forkTargets: [],
  forking: false,
  duplicating: false,
  rewindUndo: undefined,
  commitRequest: 0,
  uiStatuses: [],
  uiWidgets: [],
  run: IDLE_RUN,
  transport: 'connected',
  projectDialog: null,

  openProjectDialog(options) {
    set({
      projectDialog: {
        open: true,
        mode: options?.mode ?? (options?.project ? 'edit' : 'create'),
        project: options?.project
      }
    })
  },

  closeProjectDialog() {
    set({ projectDialog: null })
  },

  trustPrompt: null,

  openTrustPrompt(project) {
    set({ trustPrompt: project })
  },

  closeTrustPrompt() {
    set({ trustPrompt: null })
  },

  async setWorkspaceTrust(workspaceId, trust) {
    const prevSettings = get().settings
    const current = prevSettings.workspaces
    const prevTarget = current.find((workspace) => workspace.id === workspaceId)
    if (!prevTarget) {
      set({ trustPrompt: null })
      return
    }
    const next = current.map((workspace) => {
      if (workspace.id !== workspaceId) return workspace
      const updated = { ...workspace }
      if (typeof trust === 'boolean') updated.trust = trust
      else delete updated.trust
      return updated
    })
    await get().updateSettings({ workspaces: next }, { workspaces: current })
    const afterSettings = get().settings
    const afterTarget = afterSettings.workspaces.find((workspace) => workspace.id === workspaceId) ?? prevTarget
    if (get().workspace?.id === workspaceId) {
      set({ workspace: afterTarget, trustPrompt: null })
    } else {
      set({ trustPrompt: null })
    }

    const prevEffective = typeof prevTarget.trust === 'boolean' ? prevTarget.trust : prevSettings.trustProject === true
    const nextEffective = typeof afterTarget.trust === 'boolean' ? afterTarget.trust : afterSettings.trustProject === true
    if (prevEffective === nextEffective) return

    const folders = [afterTarget.path, ...(afterTarget.folders ?? [])].filter((dir) => Boolean(dir && dir.trim()))
    const matchesWorkspaceCwd = (cwd: string | undefined): boolean =>
      Boolean(cwd && folders.some((folder) => samePath(cwd, folder)))
    const activeMainKey = threadKey(viewKeyOf(get()))
    const activeSideKey = get().sideSessionKey ? threadKey(get().sideSessionKey!) : ''

    for (const [rawKey, thread] of Object.entries(get().threads)) {
      const canonical = threadKey(rawKey)
      if (!canonical) continue
      const isActiveMain = canonical === activeMainKey
      const isActiveSide = Boolean(activeSideKey && canonical === activeSideKey)
      const fallbackCwd = (isActiveMain || isActiveSide) && get().workspace?.id === workspaceId
        ? afterTarget.path
        : undefined
      if (!matchesWorkspaceCwd(thread.status.cwd || fallbackCwd)) continue
      // Never interrupt a streaming, unsettled, or dialog-blocked conversation.
      if (
        thread.isStreaming ||
        thread.run.phase !== 'idle' ||
        !thread.run.settled ||
        thread.uiRequest ||
        (thread.uiRequests?.length ?? 0) > 0
      ) continue

      const wasPrewarm = prewarmOnlyRuntimes.has(canonical)
      const isStarting = hasRuntimeEnsure(canonical) || thread.status.phase === 'starting'
      const hasLive = wasPrewarm || isStarting ||
        (typeof window.pi.runtime.has === 'function'
          ? await window.pi.runtime.has(canonical).catch(() => false)
          : false)
      if (!hasLive) continue

      prewarmOnlyRuntimes.delete(canonical)
      if (scheduledPrewarmKey === canonical) cancelScheduledPrewarm()
      if (scheduledSidePrewarmKey === canonical) cancelScheduledSidePrewarm()
      if (typeof window.pi.runtime.stop === 'function') {
        await window.pi.runtime.stop(canonical).catch(() => {})
      }

      if (get().workspace?.id === workspaceId) {
        if (isActiveMain && (wasPrewarm || canonical.startsWith('draft:') || thread.items.length > 0)) {
          get().prewarmRuntime(canonical)
        } else if (isActiveSide && get().sideChatOpen && !canonical.startsWith('draft:') && thread.items.length > 0) {
          scheduleSidePrewarm(canonical, thread.items.length)
        }
      }
    }
  },

  async setAgentMode(mode, sessionKey) {
    const key = sessionKey !== undefined ? sessionKey : viewKeyOf(get())
    if (!key) {
      get().showToast('Start a conversation first', 'warning')
      return
    }
    const own = bindGet(get, key)
    if (own().isStreaming) {
      get().showToast('Stop the current run before changing modes', 'warning')
      return
    }
    const update = bindSet(set, get, key)
    const previous = own().agentMode
    // The runtime boot can take a few seconds on a cold chat. Show the chosen
    // mode immediately so a click never looks like it did nothing; Pi's own
    // status event confirms it when the extension is ready.
    update({ agentMode: mode })
    const sendMode = () => tracedRpc(
      threadKey(key),
      'prompt',
      { message: `/desktop-mode ${mode}` },
      undefined,
      'mode-change'
    )
    const finish = async () => {
      await get().refreshState(threadKey(key))
      await get().refreshCommands(threadKey(key))
    }
    try {
      // Selecting a mode on the welcome screen starts Pi just like sending a
      // message does. The old guard on `status.phase === 'ready'` made the
      // click a silent no-op while the first runtime was still booting.
      await get().ensureRuntime(key, 'mode-change')
      await sendMode()
      await finish()
    } catch (error) {
      let message = messageOf(error)
      // An idle Pi can retain an older extension. If a fresh Pi still rejects
      // the mode, the desktop main process itself needs to be restarted.
      const unknownMode = /\bunknown (?:task )?mode\b/i
      if (unknownMode.test(message)) {
        try {
          await window.pi.runtime.stop(threadKey(key))
          await get().ensureRuntime(key, 'mode-change-reload')
          await sendMode()
          await finish()
          return
        } catch (retry) {
          message = messageOf(retry)
          if (unknownMode.test(message)) {
            message = 'Restart Pi Desktop to load the updated task modes'
          }
        }
      }
      update({ agentMode: previous, error: message })
      get().showToast(message, 'error')
    }
  },

  async runTaskCommand(command, sessionKey) {
    const key = sessionKey !== undefined ? sessionKey : viewKeyOf(get())
    if (!key) return
    try {
      // These go to Pi's extension command path, not the transcript: no
      // optimistic user message and no streaming state. The extension owns
      // the mode or goal mutation and publishes its new state back.
      await get().ensureRuntime(key, 'task-command')
      await tracedRpc(threadKey(key), 'prompt', { message: command }, 900_000, 'task-command')
      await get().refreshState(threadKey(key))
      // Pi acknowledges handled commands even if their handler raised an error.
      // Return the owning conversation's published goal so edits can be confirmed.
      return bindGet(get, key)().uiStatuses.find((entry) => entry.key === GOAL_STATUS_KEY)?.text
    } catch (error) {
      bindSet(set, get, key)({ error: messageOf(error) })
    }
  },

  async cancelSubagentTask(taskId, sessionKey) {
    const key = sessionKey || viewKeyOf(get())
    if (!key) {
      get().showToast('Start a conversation first', 'warning')
      return
    }
    try {
      // The parent turn is blocked inside the tool call, so the stop travels as
      // the extension command the subagent extension registered. Pi runs an
      // extension command immediately even while the session is streaming.
      await get().ensureRuntime(key, 'subagent-cancel')
      await tracedRpc(threadKey(key), 'prompt', { message: `/desktop-subagent-cancel ${taskId}` }, 30_000, 'subagent-cancel')
    } catch (error) {
      get().showToast(messageOf(error), 'warning')
    }
  },

  async stopSwarmWorker(name, sessionKey) {
    const key = sessionKey || viewKeyOf(get())
    if (!key) {
      get().showToast('Start a conversation first', 'warning')
      return
    }
    try {
      await tracedRpc(threadKey(key), 'prompt', { message: `/desktop-swarm-stop ${name}` }, 30_000, 'swarm-stop')
    } catch (error) {
      get().showToast(messageOf(error), 'warning')
    }
  },

  async disbandSwarmWorker(name, sessionKey) {
    const key = sessionKey || viewKeyOf(get())
    if (!key) {
      get().showToast('Start a conversation first', 'warning')
      return false
    }
    const trimmed = name.trim()
    const message = trimmed ? `/desktop-swarm-disband ${trimmed}` : '/desktop-swarm-disband'
    try {
      await tracedRpc(threadKey(key), 'prompt', { message }, 30_000, 'swarm-disband')
      return true
    } catch (error) {
      get().showToast(messageOf(error), 'warning')
      return false
    }
  },

  bootstrap() {
    if (bootstrapPromise) return bootstrapPromise
    const work = (async () => {
      // The failure being retried should not stay on screen while the new
      // attempt runs. The subscription cleanup below runs before the new
      // listeners are installed, so a half-built start cannot stack a second
      // set either.
      set({ error: undefined })
      // Client-observed timing samples live in `localStorage`, which Chromium
      // scopes by origin: a conversation measured by the built app (`file://`)
      // had no samples when the dev server was the launch mode, and TTFT — the
      // one usage reading with no transcript fallback — showed "Not measured
      // yet". The main process keeps the union; pull it in and backfill it
      // with this origin's records. The bump is for a sync that lands after
      // the usage line was first drawn.
      void syncSharedSessionTiming().then((changed) => {
        if (changed) set((state) => ({ timingRevision: (state.timingRevision ?? 0) + 1 }))
      })
      const startupTheme = new URLSearchParams(window.location.search).get('piDesktopTheme')
      const startupForcedTheme =
        startupTheme === 'light' || startupTheme === 'dark' ? startupTheme : undefined
      let settingsApplied = false

      // Launch startup metadata, model catalog, and settings together so cold start
      // pays one IPC round trip instead of a waterfall.
      void window.pi.app.info({ includePiVersion: false }).then((info) => {
        set({ info })
        if (settingsApplied && info.forcedTheme !== startupForcedTheme) {
          applyAppearance(get().settings, info.forcedTheme)
        }
      }).catch((error: unknown) => {
        console.warn('[pi-desktop] could not load app info:', error)
      })
      void get().refreshModelCatalog()

      const settings = await window.pi.settings.get()
      set({ settings })
      settingsApplied = true
      applyAppearance(settings, get().info?.forcedTheme ?? startupForcedTheme)

      // StrictMode replays effects in development. bootstrapPromise above makes
      // this single startup transaction idempotent across that replay.
      unsubscribeRuntime?.()
      const ingestRuntimeEvent = (payload: unknown): void => {
        const scoped = scopeEvent(payload, viewKeyOf(get()))
        if (!scoped) return
        handleEvent(bindSet(set, get, scoped.ownerId), bindGet(get, scoped.ownerId), scoped.event, get, scoped.ownerId, set)
      }
      const offEvent = window.pi.runtime.onEvent((payload) => {
        if (Array.isArray(payload)) {
          for (const item of payload) ingestRuntimeEvent(item)
          return
        }
        ingestRuntimeEvent(payload)
      })
      const offRekey = window.pi.runtime.onRekey?.((change) => {
        if (prewarmOnlyRuntimes.delete(change.from)) prewarmOnlyRuntimes.add(change.to)
        if (retryArmed.delete(change.from)) retryArmed.add(change.to)
        rekeyThread(set, get, change.from, change.to, change.replace)
      })
      const offQueue = window.pi.runtime.onQueue?.((queueEvent) => {
        const key = threadKey(queueEvent.ownerId)
        if (!key) return
        bindSet(set, get, key)({
          cwdWait: queueEvent.queued
            ? {
                cwd: queueEvent.cwd,
                position: queueEvent.position,
                holderOwnerId: queueEvent.holderOwnerId,
                holderCwd: queueEvent.holderCwd,
                externalHolder: queueEvent.externalHolder
              }
            : undefined
        })
        // The supervisor is holding this prompt behind another conversation in
        // the same folder. Show it in the transcript now; the empty composer
        // would otherwise be the only sign that anything was sent.
        if (!queueEvent.queued) return
        const prompts = takeQueuedPrompts(key)
        if (prompts.length === 0) return
        bindSet(set, get, key)((state) => {
          const visible = new Set(
            state.items.filter((item) => item.kind === 'user').map((item) => item.id)
          )
          const missing = prompts.filter((prompt) => !visible.has(prompt.id))
          return missing.length > 0 ? { items: [...state.items, ...missing] } : {}
        })
      })
      const offStatus = window.pi.runtime.onStatus((incoming) => {
        const scoped = scopeStatus(incoming, viewKeyOf(get()))
        if (!scoped) return
        const { ownerId: owner, status } = scoped
        // A stopped or failed process takes its live readings with it, before
        // any rewrite below turns "stopped" into a usable cold conversation.
        // Nothing else retracts them: a crash writes no `session_shutdown`.
        if (status.phase === 'stopped' || status.phase === 'error') {
          bindSet(set, get, owner)((state) => {
            const kept = state.uiStatuses.filter((entry) => !PROCESS_LIVE_STATUS_KEYS.includes(entry.key))
            return kept.length === state.uiStatuses.length ? {} : { uiStatuses: kept }
          })
        }
        // Auto-retry is process-local. A newly starting process must be armed
        // again, and a stopped process must not leave a stale session marker.
        const wasReady = status.phase === 'stopped' && retryArmed.has(owner)
        if (status.phase === 'starting' || status.phase === 'stopped') retryArmed.delete(owner)
        const ownGet = bindGet(get, owner)
        // An intentionally retired idle worker leaves a cold, usable conversation.
        const cold = status.phase === 'stopped' && !status.error && ownGet().run.settled
        const nextStatus = { ...status, cwd: status.cwd ?? ownGet().status.cwd }
        // A process started only because the conversation stayed on screen has
        // nothing to announce. Its "starting" phase would flash a spinner over
        // a transcript nobody has asked Pi to work on; "ready" lands silently
        // below, and a failure already falls back to ready.
        if (status.phase === 'starting' && prewarmOnlyRuntimes.has(owner)) return
        // A speculative failure stays usable. The real send retries startup
        // and reports its own failure. Only a clean stop allows input prewarm.
        const speculativeStop = (status.phase === 'error' || status.phase === 'stopped') &&
          prewarmOnlyRuntimes.has(owner) && ownGet().run.settled
        const projected: RuntimeStatus = speculativeStop ? { phase: 'ready', cwd: nextStatus.cwd }
          : cold ? { ...nextStatus, phase: 'ready' } : nextStatus
        if (cold && wasReady) retiredRuntimeStatuses.add(projected)
        applyRuntimeStatus(bindSet(set, get, owner), projected)
        if (status.phase === 'ready') {
          // A warmed new chat is not read back: its state is still the app's
          // own reading of the draft, and `refreshState` would take the empty
          // session file Pi announced as this conversation's identity. The send
          // binds it; a saved conversation's file exists, so it reads normally.
          const speculativeDraft = prewarmOnlyRuntimes.has(owner) && owner.startsWith('draft:')
          if (!speculativeDraft) refreshRuntimeDetails(get(), owner, true)
          // Pi skips the wait when retry is off, so a 429 settles the turn at
          // once. Arm it on the live process; the settings file is raised at launch.
          if (!retryArmed.has(owner)) {
            retryArmed.add(owner)
            void tracedRpc(owner, 'set_auto_retry', { enabled: true }, undefined, 'arm-retry').catch(() => {
              retryArmed.delete(threadKey(owner))
            })
          }
        }
      })

      const offSessionsChanged = window.pi.sessions.onChanged?.(({ file, name }) => {
        // A rename happens in the main process (auto-title, a hot or a cold
        // session) and never re-reads the session index by itself. Paint the
        // new name on the row at once, then re-read so a cold `session_info`
        // append reaches every row and the sidebar and title bar agree.
        set((state) => ({
          sessions: state.sessions.map((entry) => (entry.file === file ? { ...entry, name } : entry)),
          threads: updateThreadSessionName(state.threads, file, name),
          piState:
            state.activeSessionFile === file && state.piState
              ? { ...state.piState, sessionName: name }
              : state.piState
        }))
        void get().refreshSessions(
          file && !file.startsWith('draft:') ? { incremental: true, changed: [file] } : undefined
        )
      })

      const findConversationRow = (rawKey: string) => {
        const current = get()
        const canonical = threadKey(rawKey)
        if (deletedSessionKeys.has(canonical)) return undefined
        return conversationRows(
          current.sessions,
          current.threads,
          current.workspace?.path,
          current.info?.projectlessRoot
        ).find((row) => threadKey(row.file) === canonical)
      }

      const offNotificationOpen = window.pi.app.onNotificationOpen?.(async ({ sessionKey, reply }) => {
        if (!sessionKey) return
        let target = findConversationRow(sessionKey)
        if (!target) {
          if (deletedSessionKeys.has(threadKey(sessionKey))) return
          await get().refreshSessions().catch(() => {})
          target = findConversationRow(sessionKey)
        }
        if (!target) return
        const key = threadKey(target.file)
        if (deletedSessionKeys.has(key)) return
        if (reply === undefined) {
          void get().selectSession(target, 'notification-open')
        } else {
          const text = reply.trim()
          if (text) void get().sendPrompt(key, text, [], 'followUp')
        }
      })

      // The tray bridge is added by the preload; a renderer hot-reload can land
      // before a dev process is rebuilt with that bridge, so tolerate its absence.
      const offTrayOpen = window.pi.tray?.onOpenConversation?.(async ({ key }) => {
        if (!key) return
        // The key is a thread key (a file path or a draft id). Match through the
        // same projection the sidebar uses so a live, unflushed chat is found.
        let target = findConversationRow(key)
        if (!target) {
          if (deletedSessionKeys.has(threadKey(key))) return
          await get().refreshSessions().catch(() => {})
          target = findConversationRow(key)
        }
        if (target) void get().selectSession(target, 'tray-open')
      })

      unsubscribeRuntime = () => {
        offEvent()
        offRekey?.()
        offQueue?.()
        offStatus()
        offSessionsChanged?.()
        offNotificationOpen?.()
        offTrayOpen?.()
      }

      // A launch starts a new chat; a *reload* of a window that was already
      // reading comes back to what it held. `sessionStorage` is the difference:
      // it survives a reload and dies with the window, so the in-app Browser
      // page closing on a reload (and a run continuing off screen while the
      // window shows a new chat) cannot happen to a window that comes back.
      const reloadPlace = readReloadPlace()
      const active = settings.workspaces.find((w) => w.id === settings.activeWorkspaceId)
      const target = active ?? settings.workspaces[0]
      if (settings.activeWorkspaceId === null) {
        const place = placeForWorkspace(reloadPlace, null)
        await get().openWorkspace(
          undefined,
          place?.sessionFile ?? undefined,
          place ? 'restore-reload' : 'restore-projectless',
          place?.draftId ?? undefined
        )
      } else if (target) {
        const place = placeForWorkspace(reloadPlace, target.path)
        // The project is reopened so Pi is ready where the user works. Without
        // a reload place the conversation is not: a start stays a new chat. The
        // last conversation is still remembered for the next one and offered by
        // name on the welcome screen, and a click there is the reader asking for it.
        await get().openWorkspace(
          target,
          place?.sessionFile ?? undefined,
          place ? 'restore-reload' : 'restore-project',
          place?.draftId ?? undefined
        )
      } else {
        // No saved project can be restored (a fresh profile, or the active
        // project was deleted). A projectless chat is a valid start; leaving
        // the screen without a workspace used to strand the welcome view on a
        // non-functional "open project folder" button.
        await get().openWorkspace(undefined, undefined, 'restore-projectless')
        const nextSettings = await window.pi.settings.patch({ activeWorkspaceId: null })
        if (nextSettings) set({ settings: nextSettings })
      }
      // A reload is the same window coming back to a conversation Pi may still
      // be working on: the run lives in the main process, so the renderer that
      // timed it is gone while the agent keeps going. Pi's own state is the
      // truth the restored screen needs — read it now instead of waiting for
      // the next event (a long tool call can be silent for minutes, and until
      // it returns the conversation read as finished).
      const restoredKey = threadKey(draftKeyOf(get()))
      if (
        restoredKey && !restoredKey.startsWith('draft:') &&
        typeof window.pi.runtime.has === 'function'
      ) {
        // Not awaited: the restart's first paint is the composer, and a busy
        // Pi answers its state read on its own clock.
        void (async () => {
          try {
            if (await window.pi.runtime.has(restoredKey)) {
              await get().refreshState(restoredKey, { allowRekey: false })
            }
          } catch {
            // A conversation Pi no longer holds is simply a cold one.
          }
        })()
      }
    })()
    const guarded = work.catch((error: unknown) => {
      if (bootstrapPromise === guarded) bootstrapPromise = undefined
      set({ error: messageOf(error) })
    })
    bootstrapPromise = guarded
    // The promise only has to deduplicate the StrictMode replay while it is
    // in flight. Once it settles, a later call is a real request to restore
    // the startup state again (for example after reading changed settings).
    void guarded.finally(() => {
      if (bootstrapPromise === guarded) bootstrapPromise = undefined
    })
    return guarded
  },

  async pickWorkspace() {
    get().openProjectDialog({ mode: 'create' })
  },

  async closeWorkspace() {
    flushPendingDraftWrite()
    cancelScheduledPrewarm()
    cancelScheduledSidePrewarm()
    stopPrewarmOnlyRuntime(viewKeyOf(get()))
    stopPrewarmOnlyRuntime(get().sideSessionKey)
    const epoch = beginProjectChange(null)
    drainPending()
    pendingProjectPath = undefined
    set({ pendingProject: undefined })
    const cwd = get().workspace?.path ?? get().status.cwd ?? ''
    if (typeof window.pi.runtime.stopCwd === 'function') await window.pi.runtime.stopCwd(cwd)
    else if (viewKeyOf(get())) await window.pi.runtime.stop(viewKeyOf(get()))
    if (epoch !== workspaceEpoch) return
    const settings = await window.pi.settings.patch({ activeWorkspaceId: null })
    if (epoch !== workspaceEpoch) return
    set({ settings })
    await get().openWorkspace(undefined)
  },

  async switchProject(path, options) {
    flushPendingDraftWrite()
    const current = get().workspace
    const same = path === null
      ? !current && get().settings.activeWorkspaceId === null
      : Boolean(current && samePath(current.path, path))
    const epoch = same ? beginViewChange() : beginProjectChange(path)
    // Changing the project on screen does not stop a conversation that is
    // still running in this one, or in any other.
    void options
    if (same) {
      if (pendingProjectPath !== undefined) {
        // A queued switch is moot if the same project is opened right now.
        pendingProjectPath = undefined
        set({ pendingProject: undefined })
      }
      if (path !== null && current) {
        const currentSettings = get().settings
        const existing = currentSettings.workspaces.find((item) => samePath(item.path, path))
        if (existing) {
          const next = currentSettings.activeWorkspaceId === existing.id
            ? currentSettings
            : await window.pi.settings.patch({ activeWorkspaceId: existing.id })
          if (epoch !== workspaceEpoch) return
          const saved = next.workspaces.find((item) => item.id === existing.id || samePath(item.path, path))
          if (saved) {
            set({ workspace: saved, settings: next })
            applyAppearance(next, get().info?.forcedTheme)
            await Promise.all([get().refreshSessions(), get().refreshGit({ counts: false })])
            return epoch === workspaceEpoch ? viewKeyOf(get()) || undefined : undefined
          }
        }
        const { workspace, settings } = await window.pi.workspaces.add(path)
        if (epoch !== workspaceEpoch) return
        const next = settings.activeWorkspaceId === workspace.id
          ? settings
          : await window.pi.settings.patch({ activeWorkspaceId: workspace.id })
        if (epoch !== workspaceEpoch) return
        set({ workspace, settings: next })
        applyAppearance(next, get().info?.forcedTheme)
        await Promise.all([get().refreshSessions(), get().refreshGit({ counts: false })])
      }
      return epoch === workspaceEpoch ? viewKeyOf(get()) || undefined : undefined
    }
    pendingProjectPath = undefined
    set({ pendingProject: undefined })
    if (path === null) {
      const settings = await window.pi.settings.patch({ activeWorkspaceId: null })
      if (epoch !== workspaceEpoch) return
      set({ settings })
      return get().openWorkspace(undefined, undefined, 'project-switch')
    }
    const currentSettings = get().settings
    const known = currentSettings.workspaces.find((item) => samePath(item.path, path))
    if (known) {
      const now = Date.now()
      const workspaces = currentSettings.workspaces.map((item) =>
        samePath(item.path, path) ? { ...item, lastOpenedAt: now } : item
      )
      const next = await window.pi.settings.patch({
        workspaces,
        activeWorkspaceId: known.id
      }, { workspaces: currentSettings.workspaces })
      if (epoch !== workspaceEpoch) return
      const saved = next.workspaces.find((item) => item.id === known.id || samePath(item.path, path))
      if (saved) {
        set({ settings: next })
        applyAppearance(next, get().info?.forcedTheme)
        return get().openWorkspace({ ...saved, lastOpenedAt: now }, undefined, 'project-switch')
      }
    }
    const { workspace, settings } = await window.pi.workspaces.add(path)
    if (epoch !== workspaceEpoch) return
    const now = Date.now()
    const workspaces = settings.workspaces.map((item) =>
      samePath(item.path, path) ? { ...item, lastOpenedAt: now } : item
    )
    const next = await window.pi.settings.patch({
      workspaces,
      activeWorkspaceId: workspace.id
    }, { workspaces: settings.workspaces })
    if (epoch !== workspaceEpoch) return
    set({ settings: next })
    applyAppearance(next, get().info?.forcedTheme)
    return get().openWorkspace({ ...workspace, lastOpenedAt: now }, undefined, 'project-switch')
  },

  async queueProjectSwitch(path) {
    pendingProjectPath = path
    set({ pendingProject: { path, name: projectNameOf(get(), path) } })
    get().showToast(
      'The project opens when this run is done — stop it first to switch right away',
      'warning'
    )
  },

  async openWorkspace(workspace, sessionFile, sourceAction = 'project-open', restoreDraftId) {
    // A suggestion describes the box the reader was typing in; leaving it must
    // not carry the guess into the conversation opened next.
    get().clearPromptPrediction()
    if (sessionFile) sessionFile = threadKey(sessionFile)
    flushPendingDraftWrite()
    const currentKey = viewKeyOf(get())
    const currentSideKey = get().sideSessionKey
    if (currentKey) touchSessionLru(currentKey)
    if (currentSideKey) touchSessionLru(currentSideKey)
    stopPrewarmOnlyRuntime(currentKey)
    stopPrewarmOnlyRuntime(currentSideKey)
    cancelScheduledPrewarm()
    cancelScheduledSidePrewarm()
    const epoch = beginProjectChange(workspace?.path ?? null)
    drainPending()
    pendingProjectPath = undefined
    const savedDrafts = loadComposerDrafts()
    rememberCachedLastDraftKeys(savedDrafts.lastDraftKeys)
    const drafts = { ...savedDrafts.drafts, ...get().drafts }
    let effectiveSessionFile = sessionFile
    let draftId: string | undefined
    let cached = effectiveSessionFile ? get().threads[effectiveSessionFile] : undefined
    let restoredDraftId: string | undefined
    let reusedDraftThread = false
    if (!effectiveSessionFile) {
      // A reload names the new chat it was showing; a normal open falls back to
      // the project's remembered draft pointer.
      const preferredDraft =
        restoreDraftId && restoreDraftId.startsWith('draft:') ? restoreDraftId : undefined
      restoredDraftId = preferredDraft ?? savedDrafts.lastDraftKeys[draftWorkspaceKey(workspace)]
      if (restoredDraftId) {
        const resolved = threadKey(restoredDraftId)
        if (resolved !== restoredDraftId) {
          // `restoredDraftId` was already promoted to a session file during this
          // app session. Reuse that promoted session if it still belongs to this
          // workspace and is still empty or live; otherwise ignore the stale alias
          // and mint a fresh draft id so `draftId` and `threadKey(draftId)` never
          // split across two keys.
          const promotedThread = deletedSessionKeys.has(resolved) ? undefined : get().threads[resolved]
          if (
            promotedThread &&
            storeDraftBelongsToProject(get(), promotedThread.status.cwd, workspace?.path) &&
            (promotedThread.items.length === 0 || !promotedThread.run.settled || promotedThread.isStreaming)
          ) {
            effectiveSessionFile = resolved
            cached = promotedThread
          } else {
            restoredDraftId = undefined
            draftId = mintDraft()
          }
        } else {
          const existingDraft = get().threads[restoredDraftId]
          if (!storeDraftBelongsToProject(get(), existingDraft?.status.cwd, workspace?.path)) {
            restoredDraftId = undefined
            draftId = mintDraft()
          } else {
            const hasLiveOrContent = Boolean(
              existingDraft &&
                (existingDraft.items.length > 0 ||
                  existingDraft.isStreaming ||
                  !existingDraft.run.settled ||
                  existingDraft.cwdWait ||
                  existingDraft.uiRequest ||
                  (existingDraft.uiRequests?.length ?? 0) > 0)
            )
            draftId = restoredDraftId
            if (hasLiveOrContent) {
              cached = existingDraft
              reusedDraftThread = true
            }
          }
        }
      } else {
        draftId = mintDraft()
      }
    }
    const shouldHydrate = Boolean(effectiveSessionFile && needsSessionHydration(effectiveSessionFile, cached))
    const hydratingSessionFile = shouldHydrate ? effectiveSessionFile : undefined
    // Opening a conversation is what clears its mark: the reader has seen it.
    const thread = cached
      ? { ...cached, clientKey: cached.clientKey || mintClientKey(), notice: undefined }
      : emptyThread(workspace?.path, draftMode(get().settings), !effectiveSessionFile && !restoredDraftId)
    const noticeKey = effectiveSessionFile ? threadKey(effectiveSessionFile) : ''
    let nextSessionNotices = get().sessionNotices
    if (noticeKey && noticeKey in nextSessionNotices) {
      nextSessionNotices = { ...nextSessionNotices }
      delete nextSessionNotices[noticeKey]
      saveSessionNotices(nextSessionNotices)
    }
    if (effectiveSessionFile) {
      deletedSessionKeys.delete(effectiveSessionFile)
      deletedSessionKeys.delete(threadKey(effectiveSessionFile))
      touchSessionLru(effectiveSessionFile)
    }
    const activeKey = effectiveSessionFile ?? draftId!
    const nextSideRaw = get().sideByMainKey[threadKey(activeKey)]
    const nextSideKey = nextSideRaw ? threadKey(nextSideRaw) : undefined
    if (nextSideKey) touchSessionLru(nextSideKey)
    const protectedKeys = new Set<string>([activeKey, threadKey(activeKey)])
    if (nextSideKey) protectedKeys.add(nextSideKey)
    const prunedThreads = pruneIdleDraftThreads(get().threads, protectedKeys)
    const threads = enforceSessionLru(
      { ...prunedThreads, [activeKey]: thread },
      protectedKeys
    )
    const nextHydratingSessions = shouldHydrate && effectiveSessionFile
      ? { ...get().hydratingSessions, [effectiveSessionFile]: true as const }
      : get().hydratingSessions
    // A launch or reload restore is not a reveal: the sidebar must paint the
    // folds the reader left behind instead of expanding the restored project.
    if (sourceAction.startsWith('restore-')) {
      rememberRestoreReveal(activeKey, thread.clientKey)
      // Bootstrap may now run before the launch probe subscribes to the store.
      performance.mark?.('pi-desktop:workspace')
    }
    set({
      workspace,
      threads,
      drafts,
      draftId,
      activeSessionFile: effectiveSessionFile,
      sideSessionKey: nextSideKey,
      hydratingSessionFile,
      ...(nextHydratingSessions !== get().hydratingSessions ? { hydratingSessions: nextHydratingSessions } : {}),
      ...(nextSessionNotices !== get().sessionNotices ? { sessionNotices: nextSessionNotices } : {}),
      deskPage: null,
      error: undefined,
      composerText: undefined,
      git: undefined,
      gitReadAt: 0,
      pullRequest: undefined,
      pullRequestReadAt: 0,
      pullRequestKey: undefined,
      pendingJump: undefined,
      pendingProject: undefined,
      ...projectThread(thread),
      // Cold is ready to type. Focusing the composer starts Pi in the background.
      status:
        thread.version > 0 || (reusedDraftThread && thread.status.phase !== 'stopped')
          ? thread.status
          : { phase: 'ready', cwd: workspace?.path },
      transport: 'connected'
    })
    if (!effectiveSessionFile && draftId) persistDraftSnapshot(get(), drafts, draftId)
    if (shouldHydrate && effectiveSessionFile) void get().hydrateSession(effectiveSessionFile)
    if (get().sideChatOpen) void get().ensureSideChatForActiveMain()
    if (epoch !== workspaceEpoch) return
    // The project is on screen; start its Pi while the reader is still reading
    // the screen. A new chat is the case this is for: the app opens on one, and
    // the first prompt otherwise paid the whole per-process start-up.
    schedulePrewarm(activeKey, effectiveSessionFile ? thread.items.length : 0)
    const sessionsTask = get().refreshSessions()
    // Start the folder's Git read alongside the session index instead of serializing
    // the git subprocess behind disk scans.
    // A background refresh skips the line counts; a panel that shows them asks.
    void get().refreshGit({ counts: false })
    // Launch restores open on a new chat and do not need the session catalog
    // before dismissing the startup splash; interactive switches wait as before.
    if (sourceAction !== 'restore-project' && sourceAction !== 'restore-projectless') {
      await sessionsTask
    }
    return epoch === workspaceEpoch ? activeKey : undefined
  },

  async removeWorkspace(target, savedSettings) {
    const path = target.path
    if (!path) return
    const removesPath = !savedSettings?.workspaces.some((workspace) => samePath(workspace.path, path))
    const queuedSwitchRemoved = removesPath && typeof pendingProjectPath === 'string' && samePath(pendingProjectPath, path)
    if (queuedSwitchRemoved) {
      pendingProjectPath = undefined
      set({ pendingProject: undefined })
    }
    const active = get().workspace
    const removesActive = removesPath && Boolean(active && samePath(active.path, path))
    const removesTransitionTarget =
      removesPath && typeof projectTransitionTarget === 'string' && samePath(projectTransitionTarget, path)
    // `beginProjectChange` returns the workspace epoch, which also moves for
    // view-only changes. This guard is about the project, so it has to compare
    // the project epoch itself: using the returned value made the replacement
    // branch dead code after any new-chat/sidebar click.
    if (removesActive || queuedSwitchRemoved || removesTransitionTarget) beginProjectChange(path)
    const epoch = projectEpoch
    // Removing a project that is not the active one must not move the user
    // somewhere else; only the project that goes away needs a replacement.
    // The removal answers with the settings it wrote: re-reading them here
    // waited on the settings lock a second time for a value this call already
    // had, which is the second half of "deleting a project is slow".
    const settings = savedSettings ?? await window.pi.workspaces.remove(target.id, path)
    set({ settings })
    applyAppearance(settings, get().info?.forcedTheme)
    if (epoch !== projectEpoch) return
    const currentWorkspace = get().workspace
    if (!currentWorkspace || !samePath(currentWorkspace.path, path)) return
    if (settings.workspaces.some((workspace) => samePath(workspace.path, path))) return
    const replacement =
      settings.workspaces.find((workspace) => workspace.id === settings.activeWorkspaceId) ?? settings.workspaces[0]
    if (replacement) {
      await get().openWorkspace(replacement, undefined, 'project-remove')
    } else {
      await get().openWorkspace(undefined)
    }
  },

  async refreshSessions(options: { incremental?: boolean; changed?: string[] } = {}) {
    const epoch = projectEpoch
    const mutation = sessionMutationSeq
    const incremental = Boolean(options.incremental)
    const changedList = incremental ? [...new Set((options.changed ?? []).filter(Boolean))] : []
    const inFlight = sessionsRefreshInFlight
    if (
      inFlight &&
      inFlight.epoch === epoch &&
      inFlight.mutation === mutation &&
      inFlight.incremental === incremental
    ) {
      if (!incremental) return inFlight.promise
      for (const file of changedList) {
        if (!inFlight.changed.has(file)) inFlight.pendingChanged.add(file)
      }
      if (inFlight.pendingChanged.size === 0 && !inFlight.followUpPromise) {
        return inFlight.promise
      }
      inFlight.followUpPromise ??= inFlight.promise.then(() => {
        const nextChanged = [...inFlight.pendingChanged]
        inFlight.pendingChanged.clear()
        if (nextChanged.length === 0 || epoch !== projectEpoch || mutation !== sessionMutationSeq) {
          return
        }
        return get().refreshSessions({ incremental: true, changed: nextChanged })
      })
      return inFlight.followUpPromise
    }
    const request = ++sessionListRequest
    const entry = {
      epoch,
      mutation,
      incremental,
      changed: new Set(changedList),
      pendingChanged: new Set<string>(),
      followUpPromise: undefined as Promise<void> | undefined,
      promise: undefined as unknown as Promise<void>
    }
    const promise = (async () => {
      let answer: SessionMeta[] | SessionListDelta
      // A refresh that holds the list asks for what changed, not for every row: a
      // library of six thousand conversations answers a turn with one row where the
      // whole list is about eighteen hundred kilobytes.
      const delta = incremental && get().sessions.length > 0
      try {
        answer = await withTimeout(
          // A settled turn says which conversation it changed: the main process
          // answers from the listing it holds instead of walking the library.
          window.pi.sessions.list(
            undefined,
            incremental ? { changed: changedList, ...(delta ? { delta: true } : {}) } : undefined
          ),
          SESSION_LIST_TIMEOUT_MS,
          'Reading the conversation list took too long.'
        )
      } catch (error) {
        // Boot awaits this read before it lets go of the startup screen, and
        // the main process scans every session folder for it. A slow disk or a
        // stalled network share used to leave the whole app inert behind the
        // splash; keep the last list and let the next refresh try again.
        console.warn('[pi-desktop] could not read the conversation list:', error)
        if (epoch === projectEpoch && request === sessionListRequest) {
          get().showToast(
            'The conversation list could not be read in time. It will be refreshed again.',
            'warning'
          )
        }
        return
      }
      // The list belongs to the project, not the conversation on screen, so a
      // view change must not invalidate it. The project epoch rejects reads
      // across project switches; the request sequence rejects older same-project
      // scans. A view epoch here made new conversations vanish from the sidebar.
      if (epoch !== projectEpoch || request !== sessionListRequest) return
      if (Array.isArray(answer)) {
        set({ sessions: answer })
        return
      }
      const merged = applySessionDelta(get().sessions, answer)
      if (merged) {
        set({ sessions: merged })
        return
      }
      // The delta does not fit the list on screen (its count disagrees): the list
      // is stale, so ask for all of it rather than keep a list missing rows.
      void get().refreshSessions()
    })().finally(() => {
      if (sessionsRefreshInFlight === entry) sessionsRefreshInFlight = null
    })
    entry.promise = promise
    sessionsRefreshInFlight = entry
    return promise
  },

  async selectSession(session, sourceAction = 'sidebar-select') {
    void sourceAction
    get().clearPromptPrediction()
    flushPendingDraftWrite()
    const targetFile = threadKey(session.file)
    const currentKey = viewKeyOf(get())
    const currentSideKey = get().sideSessionKey
    if (currentKey && currentKey !== targetFile) touchSessionLru(currentKey)
    if (currentSideKey && currentKey !== targetFile) touchSessionLru(currentSideKey)
    cancelScheduledPrewarm()
    if (currentKey !== targetFile) {
      cancelScheduledSidePrewarm()
      stopPrewarmOnlyRuntime(currentKey)
      stopPrewarmOnlyRuntime(currentSideKey)
    }
    const workspace = get().workspace
    const projectless = get().info?.projectlessRoot
    const effectiveCwd =
      session.cwd && projectless && samePath(session.cwd, projectless) ? '' : session.cwd
    // The project that owns the folder, resolved before this is classified as
    // a project change or a view change. Membership in the *open* project's
    // folders is not the question: when two projects claim one folder (a
    // settings file written before the claim was refused), the settings owner
    // is the primary claimant, and the project painted below must be the one
    // `projectSettingsPatch` names — otherwise the view stays on one project
    // while `activeWorkspaceId` (and every read after it) moves to the other.
    const targetWorkspace = workspaceOfSession(get(), session)
    // A conversation in one of the open project's secondary folders is a view
    // change, not a project change: the project on screen is already its owner.
    const changesProject = effectiveCwd
      ? !workspace || targetWorkspace?.id !== workspace.id
      : Boolean(workspace || get().settings.activeWorkspaceId !== null)
    if (changesProject) beginProjectChange(effectiveCwd || null)
    else beginViewChange()
    // The project follows the conversation at once. Waiting for the settings
    // write left the screen showing P2's transcript while `workspace` still
    // named P1, and a New chat, a Git read or a runtime start in that window
    // used the folder of the conversation the reader had just left.
    const projectToken = projectEpoch
    // Paint anything still queued for the conversation being left. Those
    // reducers name their own owner, so they cannot land in the new view.
    drainPending()
    const cached = get().threads[targetFile]
    // Opening a conversation is what clears its mark: the reader has seen it.
    const thread = cached
      ? normalizeRevivableThread({
          ...cached,
          clientKey: cached.clientKey || mintClientKey(),
          notice: undefined
        })
      : emptyThread(effectiveCwd || undefined)
    let nextSessionNotices = get().sessionNotices
    if (targetFile && targetFile in nextSessionNotices) {
      nextSessionNotices = { ...nextSessionNotices }
      delete nextSessionNotices[targetFile]
      saveSessionNotices(nextSessionNotices)
    }
    // Only a draft id has no file to read. Pi can persist an assigned path
    // before the sidebar has a saved row for it.
    const live = targetFile.startsWith('draft:')
    const shouldHydrate = needsSessionHydration(targetFile, thread)
    deletedSessionKeys.delete(session.file)
    deletedSessionKeys.delete(targetFile)
    touchSessionLru(targetFile)
    if (changesProject) pendingProjectPath = undefined
    const nextSideRaw = get().sideByMainKey[targetFile]
    const nextSideKey = nextSideRaw ? threadKey(nextSideRaw) : undefined
    if (nextSideKey) touchSessionLru(nextSideKey)
    const protectedKeys = new Set<string>([targetFile])
    if (nextSideKey) protectedKeys.add(nextSideKey)
    const prunedThreads = pruneIdleDraftThreads(get().threads, protectedKeys)
    let nextSideNotices = get().sideNotices
    const baseThreads: Record<string, SessionThread> = { ...prunedThreads, [targetFile]: thread }
    if (get().sideChatOpen && nextSideKey) {
      if (nextSideKey in nextSideNotices) {
        nextSideNotices = { ...nextSideNotices }
        delete nextSideNotices[nextSideKey]
      }
      if (baseThreads[nextSideKey]?.notice) {
        baseThreads[nextSideKey] = { ...baseThreads[nextSideKey], notice: undefined }
      }
    }
    const threads = enforceSessionLru(baseThreads, protectedKeys)
    const nextHydratingSessions = shouldHydrate
      ? { ...get().hydratingSessions, [targetFile]: true as const }
      : get().hydratingSessions
    set({
      threads,
      draftId: live ? targetFile : undefined,
      activeSessionFile: live ? undefined : targetFile,
      sideSessionKey: nextSideKey,
      hydratingSessionFile: shouldHydrate ? targetFile : undefined,
      ...(nextHydratingSessions !== get().hydratingSessions ? { hydratingSessions: nextHydratingSessions } : {}),
      ...(nextSessionNotices !== get().sessionNotices ? { sessionNotices: nextSessionNotices } : {}),
      ...(nextSideNotices !== get().sideNotices ? { sideNotices: nextSideNotices } : {}),
      deskPage: null,
      error: undefined,
      composerText: undefined,
      pendingJump: undefined,
      ...(changesProject
        ? {
            workspace: targetWorkspace,
            git: undefined,
            gitReadAt: 0,
            pullRequest: undefined,
            pullRequestReadAt: 0,
            pullRequestKey: undefined,
            pendingProject: undefined
          }
        : {}),
      ...projectThread(thread)
    })
    const patch = projectSettingsPatch(get(), session, targetWorkspace)
    // A Git read belongs to the project. When the main process already points
    // at this project, start right away; otherwise wait until `settings.patch`
    // updates `activeWorkspaceId` so `git:status` does not reject a mismatch
    // and blank out the branch and diff indicators. Skip line counts on this
    // background switch; surfaces that show them ask via `ensureGitLineCounts`.
    if (changesProject && !patch) void get().refreshGit({ counts: false })
    schedulePrewarm(targetFile, session.messageCount)
    if (get().sideChatOpen) void get().ensureSideChatForActiveMain()
    try {
      const settingsPromise = patch
        ? (async () => {
            const settings = await window.pi.settings.patch(patch.value, patch.baseline)
            // The write is the project's, so only a newer *project* change may
            // discard it. A view-only change (New chat, another conversation in
            // the same folder) used to drop the answer and leave the store's
            // `activeWorkspaceId` pointing at the project the reader had left.
            if (projectToken !== projectEpoch) return
            set({ settings })
            if (changesProject) {
              gitMutationSeq += 1
              void get().refreshGit({ counts: false })
            }
          })()
        : Promise.resolve()
      // Start hydration in parallel with project settings persistence: reading
      // the JSONL does not depend on `activeWorkspaceId`.
      const hydratePromise = shouldHydrate ? get().hydrateSession(targetFile) : Promise.resolve()
      await Promise.all([settingsPromise, hydratePromise])
    } catch (error) {
      if ((get().activeSessionFile ?? get().draftId) === targetFile) {
        const nextHydrating = { ...get().hydratingSessions }
        delete nextHydrating[targetFile]
        set({
          error: messageOf(error),
          hydratingSessions: nextHydrating,
          ...(get().hydratingSessionFile === targetFile ? { hydratingSessionFile: undefined } : {})
        })
      }
    }
  },

  async hydrateSession(file, scope) {
    file = threadKey(file)
    const existingHydration = hydrationInFlight.get(file)
    if (existingHydration) return existingHydration

    const hydrate = window.pi.sessions.hydrate
    const thread = get().threads[file]
    const isSide = scope === 'side' || isSideKeyInState(file, get())
    const effectiveScope = scope ?? (isSide ? 'side' : undefined)
    const clearHydratingPatch = (): Partial<AppStore> => {
      const current = get()
      const hasEntry = file in current.hydratingSessions
      const matchesActive = current.hydratingSessionFile === file
      if (!hasEntry && !matchesActive) return {}
      const nextHydrating = hasEntry ? { ...current.hydratingSessions } : current.hydratingSessions
      if (hasEntry) delete nextHydrating[file]
      return {
        ...(hasEntry ? { hydratingSessions: nextHydrating } : {}),
        ...(matchesActive ? { hydratingSessionFile: undefined } : {})
      }
    }
    if (typeof hydrate !== 'function' || !thread || !needsSessionHydration(file, thread)) {
      const patch = clearHydratingPatch()
      if (Object.keys(patch).length > 0) set(patch)
      return
    }
    if (!(file in get().hydratingSessions)) {
      set((state) => ({
        hydratingSessions: { ...state.hydratingSessions, [file]: true }
      }))
    }
    const clientKey = thread.clientKey
    const historyWasLoaded = thread.historyLoaded

    const work = (async () => {
      try {
        let viewEpoch = workspaceEpoch
        let result = await hydrate(file, effectiveScope)
        // The main process can cancel A's read when B opens. If the reader
        // already came back to A, restart the read shared by both A selections.
        while (
          !isSide &&
          !result.messages.length && !result.taskMode &&
          get().hydratingSessionFile === file && viewEpoch !== workspaceEpoch
        ) {
          viewEpoch = workspaceEpoch
          result = await hydrate(file, effectiveScope)
        }
        if (effectiveScope === 'branch' && !result.messages.length && !result.taskMode && !result.historyTruncated) {
          // Pi delays writing a branch with no user or assistant message.
          // Its live snapshot can still contain earlier shell output.
          const data = await tracedRpc<{ messages?: AgentMessage[] }>(
            file, 'get_messages', undefined, undefined, 'hydrate-branch'
          )
          if (data?.messages) result = { ...result, messages: data.messages }
        }
        const { messages, historyTruncated, taskMode } = result
        if (!messages.length && !taskMode) return

        drainPending(file)
        const current = get().threads[file]
        if (!current || current.clientKey !== clientKey || (!historyWasLoaded && current.historyLoaded)) return
        const savedMode = current.hasLiveTaskMode ? undefined : taskMode
        const next: SessionThread = {
          ...current,
          ...(savedMode ? {
            agentMode: savedMode.mode,
            uiStatuses: replaceUiStatus(
              current.uiStatuses,
              GOAL_STATUS_KEY,
              savedMode.goal ? JSON.stringify(savedMode.goal) : ''
            )
          } : {}),
          items: mergeHydratedItems(
            markTruncatedToolOutputs(itemsFromMessages(messages), result.toolOutputsTruncated),
            current.items
          ),
          historyLoaded: true,
          historyTruncated,
          contextBreakdown: current.contextBreakdown?.source === 'request'
            ? current.contextBreakdown
            : estimateContextBreakdown(messages, current.stats?.contextUsage?.tokens),
          version: current.version + 1
        }
        const rawThreads = { ...get().threads, [file]: next }
        const threads = enforceSessionLru(rawThreads, protectedSessionKeys(get(), file))
        const isActive = get().activeSessionFile === file
        const isActiveSide = Boolean(get().sideSessionKey && threadKey(get().sideSessionKey!) === file)
        const clearHydrating = clearHydratingPatch()
        if (isActive) {
          commit({ threads, ...projectThread(next), ...clearHydrating }, { activeThreadHydrated: true })
        } else if (isActiveSide) {
          commit({ threads, ...clearHydrating }, { sideThreadHydrated: true })
        } else {
          commit({ threads, ...clearHydrating })
        }
        backfillCreatedPullRequests(file, next.items, set, get, result.originalSession === true)
      } catch (error) {
        // `openWorkspace` fires this read without awaiting it; a rejected read
        // must surface on the conversation instead of becoming an unhandled
        // rejection in the renderer.
        if (get().activeSessionFile === file) set({ error: messageOf(error) })
        else if (isSide) bindSet(set, get, file)({ error: messageOf(error) })
      } finally {
        hydrationInFlight.delete(file)
        const patch = clearHydratingPatch()
        if (Object.keys(patch).length > 0) set(patch)
      }
    })()

    hydrationInFlight.set(file, work)
    return work
  },

  /**
   * Fetch the full text of a tool result whose hydrated copy was a preview.
   *
   * The session file is the source; the main process re-verifies the path and
   * reads the recorded result back. The fetched text patches the same node the
   * transcript already shows, so the reader's row fills in where it stands.
   */
  async loadToolOutput(sessionKey, toolCallId, options = {}) {
    const key = threadKey(sessionKey)
    if (!key || !toolCallId) return
    const thread = get().threads[key]
    const item = thread?.items.find(
      (entry): entry is ToolItem => entry.kind === 'tool' && entry.toolCallId === toolCallId
    )
    if (!item || (!item.resultTruncated && !item.detailsTruncated) || item.resultLoading) return
    if (item.resultLoadFailed && !options.retry) return
    const batch = toolOutputBatchFor(key)
    if (batch.ids.has(toolCallId)) return
    batch.apply = bindSet(set, get, key)
    batch.hadTruncatedDetails.set(toolCallId, item.detailsTruncated === true)
    batch.ids.add(toolCallId)
    batch.apply((state) => ({
      items: patchTool(state.items, toolCallId, { resultLoading: true, resultLoadFailed: false })
    }))
    // Rows that open together share one read of the session file; the timer is
    // the window that lets the rest of the rows join.
    scheduleToolOutputBatch(key)
  },

  async renameSession(name: string) {
    const trimmed = name.trim()
    if (!trimmed) return false
    const file = get().activeSessionFile
    // A file on disk is renamed on its own worker, or appended cold.
    // That must not start or switch whichever process is on screen.
    if (file) return get().renameSessionFile(file, trimmed)
    try {
      const draftId = get().draftId
      await tracedRpc(draftId, 'set_session_name', { name: trimmed }, undefined, 'session-rename')
      set((state) => ({
        threads: draftId ? updateThreadSessionName(state.threads, draftId, trimmed) : state.threads,
        piState: state.piState ? { ...state.piState, sessionName: trimmed } : state.piState
      }))
      return true
    } catch (error) {
      set({ error: messageOf(error) })
      return false
    }
  },

  /**
   * Name a conversation from the list without opening it.
   * A hot conversation is renamed by its own process. A cold one gets a
   * single `session_info` line, and only when nothing else is writing the file.
   * The project on screen does not matter: renaming never switches a runtime.
   */
  async renameSessionFile(file: string, name: string) {
    const trimmed = name.trim()
    if (!trimmed || !file) return false
    try {
      if (typeof window.pi.sessions.rename !== 'function') {
        set({ error: 'Could not rename that conversation' })
        return false
      }
      sessionMutationSeq += 1
      const renamed = await window.pi.sessions.rename(file, trimmed)
      if (!renamed) {
        set({ error: 'Could not rename that conversation' })
        return false
      }
      set((state) => ({
        sessions: state.sessions.map((entry) => (entry.file === file ? { ...entry, name: trimmed } : entry)),
        threads: updateThreadSessionName(state.threads, file, trimmed),
        piState:
          state.activeSessionFile === file && state.piState
            ? { ...state.piState, sessionName: trimmed }
            : state.piState
      }))
      await get().refreshSessions()
      return true
    } catch (error) {
      set({ error: messageOf(error) })
      return false
    }
  },

  async exportSession() {
    const state = get()
    const owner = viewKeyOf(state)
    const key = threadKey(owner)
    const { items } = state.threads[key] ?? state
    if (!items.some((item) => item.kind === 'user' || item.kind === 'assistant')) {
      get().showToast('There is nothing to export yet', 'warning')
      return
    }
    try {
      // Pi may still be cold. The save dialog cannot appear until it is up, so
      // the wait has to say what it is before that dialog exists.
      get().showToast('Exporting…')
      const liveKey = await get().ensureRuntime(owner, 'session-export')
      const result = await window.pi.sessions.exportHtml(liveKey)
      if (result.cancelled) {
        if (get().toast?.text === 'Exporting…') get().clearToast()
        return
      }
      const language = get().settings.language ?? 'en'
      const saved = translate('Exported {file}', language)
        .replace('{file}', () => basename(result.path))
      const openError = result.openError
      if (openError) {
        const reason = translate('Could not open the exported file: {message}', language)
          .replace('{message}', () => openError)
        get().showToast(`${saved}. ${reason}`, 'warning', undefined, result.path)
        return
      }
      get().showToast(saved, 'info', undefined, result.path)
    } catch (error) {
      if (get().toast?.text === 'Exporting…') get().clearToast()
      bindSet(set, get, owner)({ error: messageOf(error) })
    }
  },

  async copySession(file, kind) {
    const key = threadKey(file)
    if (!key || key.startsWith('draft:')) return
    let items = get().threads[key]?.items ?? []
    if (items.length === 0) {
      try {
        // A cold sidebar row has no thread yet. `branch` scope reads its own
        // copy without cancelling whatever the view is hydrating.
        const read = await window.pi.sessions.hydrate(file, 'branch')
        items = itemsFromMessages(read.messages)
      } catch (error) {
        get().showToast(errorTextOr(error, 'Could not read the conversation'), 'error')
        return
      }
    }
    const text = kind === 'conversation' ? transcriptOf(items) : lastAssistantText(items)
    if (!text.trim()) {
      get().showToast(
        kind === 'conversation' ? 'There is nothing to copy yet' : 'There is no answer to copy yet',
        'warning'
      )
      return
    }
    try {
      await navigator.clipboard.writeText(text)
      get().showToast(kind === 'conversation' ? 'The conversation was copied' : 'The last answer was copied')
    } catch {
      get().showToast('The clipboard is not available', 'error')
    }
  },

  markSessionUnread(file) {
    const key = threadKey(file)
    if (!key || key.startsWith('draft:') || isSideKeyInState(key, get())) return
    const thread = get().threads[key]
    if (thread && thread.notice !== 'unread') {
      set((state) => ({
        threads: { ...state.threads, [key]: { ...thread, notice: 'unread' } }
      }))
    }
    get().rememberSessionNotice(file, 'unread')
  },

  async exportSessionMarkdown() {
    const state = get()
    const owner = viewKeyOf(state)
    const key = threadKey(owner)
    const { items, historyTruncated } = state.threads[key] ?? state
    if (!items.some((item) => item.kind === 'user' || item.kind === 'assistant')) {
      get().showToast('There is nothing to export yet', 'warning')
      return
    }
    const markdown = sessionMarkdown(items, {
      title:
        activeConversationTitle(state.sessions, state.threads, owner) ||
        translate('Conversation', state.settings.language),
      project: state.workspace?.path,
      exportedAt: Date.now(),
      historyTruncated
    })
    try {
      const result = await window.pi.sessions.exportMarkdown(owner, markdown)
      if (result.cancelled) return
      get().showToast(
        translate('Exported {file}', get().settings.language ?? 'en').replace('{file}', () => basename(result.path)),
        'info',
        undefined,
        result.path
      )
    } catch (error) {
      bindSet(set, get, owner)({ error: messageOf(error) })
    }
  },

  async deleteSession(file: string) {
    const session = get().sessions.find((entry) => entry.file === file)
    const canonicalFile = threadKey(file)
    const boundSideRaw = get().sideByMainKey[file] ?? get().sideByMainKey[canonicalFile]
    const boundSideKey = boundSideRaw ? threadKey(boundSideRaw) : undefined
    try {
      if (typeof window.pi.runtime.stop === 'function') {
        try {
          await window.pi.runtime.stop(file)
        } catch {
          /* a cold conversation has no process */
        }
        if (boundSideKey) {
          try {
            await window.pi.runtime.stop(boundSideKey)
          } catch {
            /* side chat may be cold */
          }
        }
      }
      if (typeof window.pi.sideChat?.stopForParent === 'function') {
        await window.pi.sideChat.stopForParent(file).catch(() => {})
      }
      sessionMutationSeq += 1
      const removed = await window.pi.sessions.remove(file)
      if (!removed) {
        await get().refreshSessions().catch(() => {})
        const language = get().settings.language ?? 'en'
        const targetName = session?.name || translate('the conversation', language)
        set({ error: translate('Could not delete {name}', language).replace('{name}', () => targetName) })
        return
      }
      const currentState = get()
      const threads = { ...currentState.threads }
      clearThreadExtensionUiMeta(threads[file])
      clearThreadExtensionUiMeta(threads[canonicalFile])
      if (boundSideKey) clearThreadExtensionUiMeta(threads[boundSideKey])
      delete threads[file]
      delete threads[canonicalFile]
      if (boundSideKey) delete threads[boundSideKey]
      clearClientFollowUps(file)
      clearClientFollowUps(canonicalFile)
      if (boundSideKey) clearClientFollowUps(boundSideKey)
      let drafts = dropPromotedDraft(currentState, file, { ...currentState.drafts })
      if (canonicalFile !== file) drafts = dropPromotedDraft(currentState, canonicalFile, drafts)
      delete drafts[file]
      delete drafts[canonicalFile]
      if (boundSideKey) delete drafts[boundSideKey]
      const sideByMainKey = { ...currentState.sideByMainKey }
      delete sideByMainKey[file]
      delete sideByMainKey[canonicalFile]
      const sideParentByKey = { ...currentState.sideParentByKey }
      const sideQuotes = { ...currentState.sideQuotes }
      const sideNotices = { ...currentState.sideNotices }
      const sideModelOverrides = { ...currentState.sideModelOverrides }
      const sideThinkingOverrides = { ...currentState.sideThinkingOverrides }
      const hydratingSessions = { ...currentState.hydratingSessions }
      const composerTexts = { ...currentState.composerTexts }
      const composerInserts = { ...currentState.composerInserts }
      delete hydratingSessions[file]
      delete hydratingSessions[canonicalFile]
      delete composerTexts[file]
      delete composerTexts[canonicalFile]
      delete composerInserts[file]
      delete composerInserts[canonicalFile]
      if (boundSideKey) {
        delete sideParentByKey[boundSideKey]
        delete sideQuotes[boundSideKey]
        delete sideNotices[boundSideKey]
        delete sideModelOverrides[boundSideKey]
        delete sideThinkingOverrides[boundSideKey]
        delete hydratingSessions[boundSideKey]
        delete composerTexts[boundSideKey]
        delete composerInserts[boundSideKey]
        forgetDeletedThread(boundSideKey)
      }
      forgetDeletedThread(file)
      get().forgetSessionNotice(file)
      // The conversation is gone, so is what it opened: the sidebar has no row
      // left to carry the mark, and the entry would only name a dead file.
      const key = canonicalFile
      const latestPullRequests = get().createdPullRequests
      if (key && (key in latestPullRequests || file in latestPullRequests)) {
        const createdPullRequests = { ...latestPullRequests }
        delete createdPullRequests[key]
        if (file !== key) delete createdPullRequests[file]
        saveCreatedPullRequests(createdPullRequests)
        set({ createdPullRequests })
      }
      const sessions = currentState.sessions.filter((entry) => entry.file !== file)
      const clearingActiveSide = Boolean(
        boundSideKey &&
          currentState.sideSessionKey &&
          threadKey(currentState.sideSessionKey) === boundSideKey
      )
      if (currentState.activeSessionFile === file) {
        cancelScheduledSidePrewarm()
        const draftId = mintDraft()
        const thread = emptyThread(currentState.workspace?.path, draftMode(currentState.settings), true)
        threads[draftId] = thread
        persistDraftSnapshot(currentState, drafts, draftId)
        set({
          sessions,
          threads,
          drafts,
          sideByMainKey,
          sideParentByKey,
          sideQuotes,
          sideNotices,
          sideModelOverrides,
          sideThinkingOverrides,
          hydratingSessions,
          composerTexts,
          composerInserts,
          sideSessionKey: undefined,
          draftId,
          activeSessionFile: undefined,
          hydratingSessionFile: undefined,
          error: undefined,
          composerText: undefined,
          pendingJump: undefined,
          ...projectThread(thread)
        })
        if (get().sideChatOpen) void get().ensureSideChatForActiveMain()
      } else {
        persistDraftSnapshot(currentState, drafts)
        set({
          sessions,
          threads,
          drafts,
          sideByMainKey,
          sideParentByKey,
          sideQuotes,
          sideNotices,
          sideModelOverrides,
          sideThinkingOverrides,
          hydratingSessions,
          composerTexts,
          composerInserts,
          ...(clearingActiveSide ? { sideSessionKey: undefined } : {})
        })
      }
      let preferenceCleanupError: string | undefined
      try {
        await queueSessionSettings(async () => {
          const pinned = get().settings.pinnedSessions ?? []
          const archived = get().settings.archivedSessions ?? []
          if (!pinned.includes(file) && !archived.includes(file)) return
          const settings = await window.pi.settings.patch({
            ...(pinned.includes(file) ? { pinnedSessions: pinned.filter((entry) => entry !== file) } : {}),
            ...(archived.includes(file) ? { archivedSessions: archived.filter((entry) => entry !== file) } : {})
          }, { pinnedSessions: pinned, archivedSessions: archived })
          set({ settings })
        })
      } catch (error) {
        preferenceCleanupError = messageOf(error)
      }
      await get().refreshSessions()
      if (preferenceCleanupError) {
        const language = get().settings.language ?? 'en'
        set({
          error: translate(
            'Conversation deleted, but saved preferences could not be updated: {message}',
            language
          ).replace('{message}', () => translate(preferenceCleanupError, language))
        })
      }
      get().showToast('Conversation deleted')
    } catch (error) {
      set({ error: messageOf(error) })
    }
  },

  async archiveSession(file) {
    if (!file || file.startsWith('draft:')) return
    try {
      const archivedNow = await queueSessionSettings(async () => {
        if (!get().sessions.some((session) => session.file === file)) return false
        const archived = get().settings.archivedSessions ?? []
        if (archived.includes(file)) return false
        // Keep restore/pin operations behind this transition while the runtime
        // stops; otherwise a fast restore can observe the old settings and be
        // overwritten by this delayed archive.
        if (typeof window.pi.runtime.stop === 'function') {
          await window.pi.runtime.stop(file)
          const boundSide = get().sideByMainKey[file] ?? get().sideByMainKey[threadKey(file)]
          if (boundSide) await window.pi.runtime.stop(threadKey(boundSide)).catch(() => {})
        }
        if (typeof window.pi.sideChat?.stopForParent === 'function') {
          await window.pi.sideChat.stopForParent(file).catch(() => {})
        }
        const pinned = get().settings.pinnedSessions ?? []
        const settings = await window.pi.settings.patch({
          archivedSessions: [...archived, file],
          ...(pinned.includes(file)
            ? { pinnedSessions: pinned.filter((entry) => entry !== file) }
            : {})
        }, { pinnedSessions: pinned, archivedSessions: archived })
        set({ settings })
        return true
      })
      if (!archivedNow) return
      get().forgetSessionNotice(file)
      const canonicalFile = threadKey(file)
      const current = get()
      const boundSideRaw = current.sideByMainKey[file] ?? current.sideByMainKey[canonicalFile]
      const boundSideKey = boundSideRaw ? threadKey(boundSideRaw) : undefined
      const needsThreadPatch = Boolean(
        current.threads[file]?.notice ||
        current.threads[canonicalFile]?.notice ||
        (boundSideKey && current.threads[boundSideKey]?.notice)
      )
      const needsSideNoticePatch = Boolean(boundSideKey && boundSideKey in current.sideNotices)
      if (needsThreadPatch || needsSideNoticePatch) {
        set((state) => {
          let nextThreads = state.threads
          const clearNotice = (key: string | undefined) => {
            if (!key) return
            const thread = nextThreads[key]
            if (!thread || thread.notice === undefined) return
            if (nextThreads === state.threads) nextThreads = { ...state.threads }
            nextThreads[key] = { ...thread, notice: undefined }
          }
          clearNotice(file)
          if (canonicalFile !== file) clearNotice(canonicalFile)
          clearNotice(boundSideKey)
          let nextSideNotices = state.sideNotices
          if (boundSideKey && boundSideKey in state.sideNotices) {
            nextSideNotices = { ...state.sideNotices }
            delete nextSideNotices[boundSideKey]
          }
          return {
            ...(nextThreads !== state.threads ? { threads: nextThreads } : {}),
            ...(nextSideNotices !== state.sideNotices ? { sideNotices: nextSideNotices } : {}),
            ...(state.activeSessionFile === file && state.notice !== undefined ? { notice: undefined } : {})
          }
        })
      }
      if (get().activeSessionFile === file) await get().newChat()
      get().showToast('Conversation archived')
    } catch (error) {
      set({ error: messageOf(error) })
    }
  },

  async restoreSession(file) {
    if (!file) return
    try {
      const restored = await queueSessionSettings(async () => {
        const archived = get().settings.archivedSessions ?? []
        if (!archived.includes(file)) return false
        const settings = await window.pi.settings.patch({
          archivedSessions: archived.filter((entry) => entry !== file)
        }, { archivedSessions: archived })
        set({ settings })
        return true
      })
      if (restored) get().showToast('Conversation restored to the sidebar')
    } catch (error) {
      set({ error: messageOf(error) })
    }
  },

  async newChat(options) {
    get().clearPromptPrediction()
    const current = get()
    const currentKey = viewKeyOf(current)
    const currentSideKey = current.sideSessionKey
    // Paint everything still queued for the conversation being left before the
    // snapshot this method commits from. The drain writes into `threads`, so a
    // snapshot taken ahead of it carried the map that predates the queued
    // message_start/delta: committing that stale map dropped the message, and
    // every later update for the conversation followed it.
    beginViewChange()
    drainPending()
    const state = get()
    const draftId = newChatDraft(state)
    // New chat on the blank new chat that is already on screen keeps that
    // chat — and with it the Pi that is warming the box it is about to be
    // typed into. Every other case leaves the old conversation behind.
    const keepsWarmChat = draftId === currentKey
    if (currentKey) touchSessionLru(currentKey)
    if (currentSideKey) touchSessionLru(currentSideKey)
    if (!keepsWarmChat) {
      stopPrewarmOnlyRuntime(currentKey)
      stopPrewarmOnlyRuntime(currentSideKey)
      cancelScheduledPrewarm()
      cancelScheduledSidePrewarm()
    }
    const existingThread = state.threads[draftId]
    const thread = existingThread
      ? options?.agentMode && existingThread.agentMode !== options.agentMode
        ? { ...existingThread, agentMode: options.agentMode }
        : existingThread
      : emptyThread(state.workspace?.path, options?.agentMode ?? draftMode(state.settings), true)
    // A kept warm chat was started with the old mode's seed. Stop the
    // speculative process so the prewarm below boots into the new mode instead
    // of the kickoff landing in a process that cannot run the tool.
    if (keepsWarmChat && options?.agentMode && existingThread?.agentMode !== options.agentMode) {
      stopPrewarmOnlyRuntime(draftId)
    }
    const prunedThreads = pruneIdleDraftThreads(state.threads, draftId)
    const threads = enforceSessionLru(
      { ...prunedThreads, [draftId]: thread },
      draftId
    )
    persistDraftSnapshot(get(), get().drafts, draftId)
    set({
      draftId,
      activeSessionFile: undefined,
      sideSessionKey: undefined,
      hydratingSessionFile: undefined,
      deskPage: null,
      error: undefined,
      composerText: undefined,
      pendingJump: undefined,
      threads,
      stats: undefined,
      ...projectThread(thread),
      status: { phase: 'ready', cwd: get().workspace?.path }
    })
    if (get().sideChatOpen) void get().ensureSideChatForActiveMain()
    // A new chat is warmed at once: it is the box the reader is about to type
    // into, so its Pi start is the whole latency of the first prompt.
    schedulePrewarm(draftId, 0)
    // A new chat is a box to type in: once the branch has rendered, put the
    // caret in it. A dialog, a menu, the lightbox or a covering panel owns the
    // keyboard at that moment, and a desk page had no composer to focus.
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      setTimeout(() => {
        if (typeof document !== 'undefined' && document.querySelector(
          '.modal-layer, .lightbox-layer, .popover, .tool-tab-menu, .tool-panel--overlay, .tool-panel--maximized'
        )) return
        window.dispatchEvent(new CustomEvent('pi:focus-composer', { detail: { target: 'main' } }))
      }, 0)
    }
  },

  async ensureRuntime(sessionKey = viewKeyOf(get()), sourceAction = 'ensure') {
    const key = threadKey(sessionKey)
    if (!key) throw new Error('Missing conversation id')
    const isPrewarm = sourceAction === 'composer-focus'
    const wasPrewarm = !isPrewarm && prewarmOnlyRuntimes.has(key)
    if (!isPrewarm) {
      prewarmOnlyRuntimes.delete(key)
      if (scheduledPrewarmKey === key) cancelScheduledPrewarm()
      if (scheduledSidePrewarmKey === key) cancelScheduledSidePrewarm()
    }
    if (typeof window.pi.runtime.ensure !== 'function') return key
    const state = get()
    const thread = state.threads[key]
    if (thread) retiredRuntimeStatuses.delete(thread.status)
    const fresh = key.startsWith('draft:')
    const isSide = isSideKeyInState(key, state)
    const parentRaw = isSide
      ? (state.sideParentByKey[key] ?? state.sideParentByKey[sessionKey] ?? viewKeyOf(state))
      : undefined
    const parentCanonical = parentRaw ? threadKey(parentRaw) : undefined
    const parentThread = parentCanonical ? state.threads[parentCanonical] : undefined
    const parentSession = parentCanonical && !parentCanonical.startsWith('draft:')
      ? sessionByFile(state.sessions, parentCanonical)
      : undefined
    let launchModel: string | undefined = fresh ? state.settings.model : undefined
    let launchThinking: string | undefined = fresh ? state.settings.thinkingLevel : undefined
    if (isSide && fresh) {
      const override = state.sideModelOverrides[key] ?? state.sideModelOverrides[sessionKey]
      if (override) {
        launchModel = override.spec
      } else {
        const models = selectableModels(
          parentThread?.models ?? state.models,
          state.catalogModels,
          state.disabledModelSpecs
        )
        const parentModel = resolveEffectiveSessionModel(state, parentCanonical, models)
        launchModel = parentModel
          ? `${parentModel.provider}/${parentModel.id}`
          : (parentSession?.model ?? state.settings.model)
      }
      launchThinking =
        state.sideThinkingOverrides[key] ??
        state.sideThinkingOverrides[sessionKey] ??
        resolveEffectiveThinkingLevel(state, parentCanonical)
    }
    const cwd = isSide
      ? (thread?.status.cwd ?? parentThread?.status.cwd ?? parentSession?.cwd ?? state.workspace?.path ?? '')
      : (thread?.status.cwd ?? (fresh ? undefined : sessionByFile(state.sessions, key)?.cwd) ??
          (viewKeyOf(state) === key ? state.workspace?.path : '') ?? '')
    const ensureOptions: RuntimeEnsureOptions = {
      sessionKey: key,
      cwd,
      sessionFile: fresh ? undefined : key,
      ...(isSide
        ? {
            role: 'side' as const,
            parentSessionKey: parentCanonical || undefined
          }
        : {}),
      // A resumed conversation restores its own model and reasoning from Pi.
      model: launchModel,
      thinkingLevel: launchThinking,
      // A draft's chip is the mode the reader sees before Pi boots, so a new
      // process starts in that mode instead of re-reading the saved default.
      // Resumed conversations ignore this: their session entries decide.
      ...(fresh && !isSide ? { defaultAgentMode: state.threads[key]?.agentMode } : {}),
      ...(isPrewarm ? { prewarm: true } : {}),
      trace: { sourceAction, uiSessionId: key }
    }
    const ensure = { key }
    runtimeEnsuresInFlight.add(ensure)
    try {
      const ensured = await window.pi.runtime.ensure(ensureOptions)
      if (!ensured.ok) throw new Error(ensured.error ?? 'Pi did not start')
      const liveKey = threadKey(key)
      // Prewarm and the first send can await the same start. Share the model
      // change so each caller waits for confirmation before it sends a prompt.
      const pending = pendingModelSelections.get(liveKey)
      if (pending) await (pending.result ??= pending.apply(liveKey))
    } finally {
      runtimeEnsuresInFlight.delete(ensure)
      const owner = threadKey(key)
      const pending = pendingModelSelections.get(owner)
      if ((pending?.duringStartup || pending?.result) && !hasRuntimeEnsure(owner)) {
        pendingModelSelections.delete(owner)
      }
    }
    const liveKey = threadKey(key)
    const pendingThinking = pendingThinkingSelections.get(liveKey) ?? pendingThinkingSelections.get(key)
    if (pendingThinking) {
      pendingThinkingSelections.delete(key)
      pendingThinkingSelections.delete(liveKey)
      await tracedRpc(
        liveKey,
        'set_thinking_level',
        { level: pendingThinking },
        undefined,
        'restore-thinking'
      )
    }
    if (wasPrewarm) {
      // Speculative prewarm skipped `refreshCommands` and `refreshState` while the
      // draft was untouched so no empty session was probed early. Once a real
      // action adopts the warm process, read Pi's commands, models, and reasoning
      // levels without rekeying an unflushed `draft:` path prematurely.
      refreshRuntimeDetails(get(), liveKey, !liveKey.startsWith('draft:'))
    }
    return liveKey
  },

  prewarmRuntime(sessionKey = viewKeyOf(get()), trigger = 'focus') {
    const key = threadKey(sessionKey)
    if (!key || key.startsWith(SIDE_DRAFT_PREFIX) || typeof window.pi.runtime.ensure !== 'function') return
    // Focus can survive the supervisor's idle timeout. An edit in that same
    // box gets one speculative start, never one IPC per keystroke.
    if (trigger === 'input') {
      const status = get().threads[key]?.status
      if (!status || !retiredRuntimeStatuses.has(status) || hasRuntimeEnsure(key)) return
    }
    // Focusing the composer can beat the new-chat timer by one tick.
    if (scheduledPrewarmKey === key) cancelScheduledPrewarm()
    if (prewarmOnlyRuntimes.has(key) && hasRuntimeEnsure(key)) return
    // A run already owns the process; marking it speculative would let a view
    // change stop work that is still going.
    if (get().threads[key]?.isStreaming || get().threads[key]?.run.settled === false) return
    prewarmOnlyRuntimes.add(key)
    void get().ensureRuntime(key, 'composer-focus').catch(() => {
      // Keep the cold composer usable; an actual send retries and reports errors.
    })
  },

  async ensureSideChatForActiveMain() {
    const mainRaw = viewKeyOf(get())
    if (!mainRaw) return undefined
    const canonicalMain = threadKey(mainRaw)
    const inFlight = sideResolveInFlight.get(canonicalMain)
    if (inFlight) return inFlight

    const work = (async (): Promise<string | undefined> => {
      const state = get()
      const mainThread = state.threads[canonicalMain]
      const cwd = mainThread?.status.cwd ?? sessionByFile(state.sessions, canonicalMain)?.cwd ?? state.workspace?.path ?? ''
      let resolvedRaw: string | undefined
      let resolvedHasHistory = false
      if (typeof window.pi?.sideChat?.resolve === 'function') {
        try {
          const snapshot = await window.pi.sideChat.resolve(canonicalMain, cwd)
          resolvedRaw = snapshot?.activeSideKey
          resolvedHasHistory = Boolean(snapshot?.hasPersistedHistory)
        } catch {
          // Fall back to a local side draft when main-process resolution is unavailable.
        }
      }
      const currentMain = threadKey(canonicalMain)
      const latest = get()
      const existingBound = latest.sideByMainKey[currentMain] ?? latest.sideByMainKey[canonicalMain]
      const resolvedKey = threadKey(resolvedRaw || existingBound || mintSideDraftKey())
      deletedSessionKeys.delete(resolvedKey)
      if (!resolvedKey.startsWith('draft:')) touchSessionLru(resolvedKey)

      const isStillActiveMain = threadKey(viewKeyOf(latest)) === currentMain
      const prevBound = existingBound ? threadKey(existingBound) : undefined
      const migratingProvisional = Boolean(prevBound && prevBound !== resolvedKey)

      const existingThread = latest.threads[resolvedKey]
      const materialized: SessionThread = existingThread
        ? normalizeRevivableThread({
            ...existingThread,
            clientKey: existingThread.clientKey || mintClientKey(),
            ...(isStillActiveMain && latest.sideChatOpen && latest.deskPage === null
              ? { notice: undefined }
              : {})
          })
        : emptyThread(cwd || latest.workspace?.path, 'default', resolvedKey.startsWith('draft:'))

      const shouldHydrate =
        !resolvedKey.startsWith('draft:') && needsSessionHydration(resolvedKey, materialized)

      const nextSideByMainKey = { ...latest.sideByMainKey, [currentMain]: resolvedKey }
      const nextSideParentByKey = { ...latest.sideParentByKey, [resolvedKey]: currentMain }
      let nextSideQuotes = latest.sideQuotes
      let nextDrafts = latest.drafts
      let nextSideModelOverrides = latest.sideModelOverrides
      let nextSideThinkingOverrides = latest.sideThinkingOverrides
      let nextSideNotices = latest.sideNotices

      if (migratingProvisional && prevBound) {
        delete nextSideParentByKey[prevBound]
        if (prevBound in latest.sideQuotes) {
          nextSideQuotes = { ...latest.sideQuotes }
          const prevQuotes = nextSideQuotes[prevBound] ?? []
          delete nextSideQuotes[prevBound]
          const existingQuotes = nextSideQuotes[resolvedKey] ?? []
          const mergedQuotes = [...existingQuotes]
          for (const ref of prevQuotes) {
            if (!mergedQuotes.some((item) => sameSideReferenceTarget(item, ref))) {
              mergedQuotes.push(ref)
            }
          }
          if (mergedQuotes.length > 0) {
            nextSideQuotes[resolvedKey] = mergedQuotes.slice(0, MAX_SIDE_CHAT_REFERENCES)
          }
        }
        if (prevBound in latest.drafts && !(resolvedKey in latest.drafts)) {
          nextDrafts = { ...latest.drafts, [resolvedKey]: latest.drafts[prevBound] }
          delete nextDrafts[prevBound]
        }
        if (prevBound in latest.sideModelOverrides && !(resolvedKey in latest.sideModelOverrides)) {
          nextSideModelOverrides = {
            ...latest.sideModelOverrides,
            [resolvedKey]: latest.sideModelOverrides[prevBound]
          }
          delete nextSideModelOverrides[prevBound]
        }
        if (prevBound in latest.sideThinkingOverrides && !(resolvedKey in latest.sideThinkingOverrides)) {
          nextSideThinkingOverrides = {
            ...latest.sideThinkingOverrides,
            [resolvedKey]: latest.sideThinkingOverrides[prevBound]
          }
          delete nextSideThinkingOverrides[prevBound]
        }
      }

      if (isStillActiveMain && latest.sideChatOpen && latest.deskPage === null && resolvedKey in nextSideNotices) {
        nextSideNotices = { ...nextSideNotices }
        delete nextSideNotices[resolvedKey]
      }

      const rawThreads: Record<string, SessionThread> = {
        ...latest.threads,
        [resolvedKey]: materialized
      }
      if (migratingProvisional && prevBound && prevBound.startsWith(SIDE_DRAFT_PREFIX) && !hasThreadWork(rawThreads[prevBound] ?? emptyThread())) {
        delete rawThreads[prevBound]
      }
      const threads = enforceSessionLru(
        rawThreads,
        protectedSessionKeys(latest, currentMain, resolvedKey)
      )
      const nextHydratingSessions = shouldHydrate
        ? { ...latest.hydratingSessions, [resolvedKey]: true as const }
        : latest.hydratingSessions

      set({
        threads,
        sideByMainKey: nextSideByMainKey,
        sideParentByKey: nextSideParentByKey,
        ...(isStillActiveMain ? { sideSessionKey: resolvedKey } : {}),
        ...(nextSideQuotes !== latest.sideQuotes ? { sideQuotes: nextSideQuotes } : {}),
        ...(nextDrafts !== latest.drafts ? { drafts: nextDrafts } : {}),
        ...(nextSideModelOverrides !== latest.sideModelOverrides
          ? { sideModelOverrides: nextSideModelOverrides }
          : {}),
        ...(nextSideThinkingOverrides !== latest.sideThinkingOverrides
          ? { sideThinkingOverrides: nextSideThinkingOverrides }
          : {}),
        ...(nextSideNotices !== latest.sideNotices ? { sideNotices: nextSideNotices } : {}),
        ...(nextHydratingSessions !== latest.hydratingSessions
          ? { hydratingSessions: nextHydratingSessions }
          : {})
      })

      if (shouldHydrate) {
        void get().hydrateSession(resolvedKey, 'side')
      }
      if (isStillActiveMain && get().sideChatOpen && get().deskPage === null && !resolvedKey.startsWith('draft:')) {
        scheduleSidePrewarm(resolvedKey, resolvedHasHistory ? 1 : materialized.items.length)
      }
      return resolvedKey
    })().finally(() => {
      if (sideResolveInFlight.get(canonicalMain) === work) {
        sideResolveInFlight.delete(canonicalMain)
      }
    })

    sideResolveInFlight.set(canonicalMain, work)
    return work
  },

  async clearActiveSideChat() {
    const beforeClear = get()
    const mainRaw = viewKeyOf(beforeClear)
    if (!mainRaw) return undefined
    const requestedMainKey = threadKey(mainRaw)
    const prevRaw = beforeClear.sideByMainKey[requestedMainKey] ?? beforeClear.sideSessionKey
    const clearCwd =
      beforeClear.threads[requestedMainKey]?.status.cwd ??
      beforeClear.sessions.find((entry) => entry.file === requestedMainKey)?.cwd ??
      beforeClear.workspace?.path ??
      ''
    cancelScheduledSidePrewarm()
    let nextKey: string
    try {
      const snapshot = await window.pi.sideChat.clear(requestedMainKey, clearCwd)
      nextKey = threadKey(snapshot.activeSideKey)
    } catch (error) {
      get().showToast(messageOf(error), 'error')
      return undefined
    }
    const mainKey = threadKey(requestedMainKey)
    const prevKey = prevRaw ? threadKey(prevRaw) : undefined
    const state = get()
    const freshThread = emptyThread(clearCwd || undefined, 'default', nextKey.startsWith('draft:'))

    const threads = { ...state.threads }
    const drafts = { ...state.drafts }
    const sideParentByKey = { ...state.sideParentByKey }
    const sideQuotes = { ...state.sideQuotes }
    const sideNotices = { ...state.sideNotices }
    const sideModelOverrides = { ...state.sideModelOverrides }
    const sideThinkingOverrides = { ...state.sideThinkingOverrides }
    const hydratingSessions = { ...state.hydratingSessions }
    const composerTexts = { ...state.composerTexts }
    const composerInserts = { ...state.composerInserts }
    let removedDraft = false

    if (prevKey && prevKey !== nextKey) {
      clearThreadExtensionUiMeta(threads[prevKey])
      delete threads[prevKey]
      clearClientFollowUps(prevKey)
      if (prevKey in drafts) {
        delete drafts[prevKey]
        removedDraft = true
      }
      delete sideParentByKey[prevKey]
      delete sideQuotes[prevKey]
      delete sideNotices[prevKey]
      delete sideModelOverrides[prevKey]
      delete sideThinkingOverrides[prevKey]
      delete hydratingSessions[prevKey]
      delete composerTexts[prevKey]
      delete composerInserts[prevKey]
      forgetDeletedThread(prevKey)
    }

    deletedSessionKeys.delete(nextKey)
    clearThreadExtensionUiMeta(threads[nextKey])
    threads[nextKey] = freshThread
    sideParentByKey[nextKey] = mainKey
    const sideByMainKey = { ...state.sideByMainKey, [mainKey]: nextKey }

    if (removedDraft) persistDraftSnapshot(state, drafts)
    set({
      threads,
      drafts,
      ...(threadKey(viewKeyOf(state)) === mainKey ? { sideSessionKey: nextKey } : {}),
      sideByMainKey,
      sideParentByKey,
      sideQuotes,
      sideNotices,
      sideModelOverrides,
      sideThinkingOverrides,
      hydratingSessions,
      composerTexts,
      composerInserts
    })
    return nextKey
  },

  async stopSideChat() {
    const sideKey = get().sideSessionKey
    if (!sideKey) return
    await get().stopSession(sideKey)
  },

  dismissSessionError(sessionKey) {
    const raw = sessionKey ?? viewKeyOf(get())
    const key = raw ? threadKey(raw) : ''
    if (!key) {
      set({ error: undefined })
      return
    }
    bindSet(set, get, key)({ error: undefined })
  },

  async restartSession(sessionKey) {
    const raw = sessionKey ?? viewKeyOf(get())
    const key = raw ? threadKey(raw) : ''
    if (!key) return
    const update = bindSet(set, get, key)
    const ownGet = bindGet(get, key)
    const current = ownGet()
    if (
      current.status.phase !== 'stopped' &&
      current.status.phase !== 'error' &&
      (current.isStreaming || (current.run.phase !== 'idle' && !current.run.settled))
    ) {
      return
    }
    update((state) => ({
      error: undefined,
      status: { ...state.status, phase: 'starting', error: undefined },
      transport: 'connected'
    }))
    try {
      await get().ensureRuntime(key, 'manual-restart')
      const liveKey = threadKey(key)
      const latest = bindGet(get, liveKey)()
      if (latest.status.phase === 'starting') {
        bindSet(set, get, liveKey)((state) => ({
          status: { ...state.status, phase: 'ready', error: undefined },
          transport: 'connected'
        }))
      }
    } catch (error) {
      const liveKey = threadKey(key)
      const message = messageOf(error)
      bindSet(set, get, liveKey)((state) => ({
        error: message,
        status: { ...state.status, phase: 'error', error: message },
        transport: 'disconnected'
      }))
    }
  },

  attachSideReference(input, sideKey) {
    const state = get()
    const mainRaw = viewKeyOf(state)
    const mainKey = mainRaw ? threadKey(mainRaw) : ''
    let targetSide = sideKey
      ? threadKey(sideKey)
      : state.sideSessionKey
        ? threadKey(state.sideSessionKey)
        : mainKey && state.sideByMainKey[mainKey]
          ? threadKey(state.sideByMainKey[mainKey])
          : ''
    let provisioned = false
    if (!targetSide) {
      targetSide = mintSideDraftKey()
      provisioned = true
    }
    const normalized = normalizeSideReference(input, mainKey)
    const currentList = state.sideQuotes[targetSide] ?? []
    const existingIndex = currentList.findIndex((item) => sameSideReferenceTarget(item, normalized))
    if (existingIndex === -1 && currentList.length >= MAX_SIDE_CHAT_REFERENCES) {
      get().showToast('Up to 6 references can be attached', 'warning')
      return undefined
    }
    const nextList =
      existingIndex >= 0
        ? currentList.map((item, idx) =>
            idx === existingIndex ? { ...normalized, id: item.id } : item
          )
        : [...currentList, normalized]
    const storedRef = existingIndex >= 0 ? nextList[existingIndex] : normalized

    set((latest) => {
      const patch: Partial<AppStore> = {
        sideQuotes: {
          ...latest.sideQuotes,
          [targetSide]: nextList
        }
      }
      if (provisioned && mainKey) {
        patch.sideByMainKey = { ...latest.sideByMainKey, [mainKey]: targetSide }
        patch.sideParentByKey = { ...latest.sideParentByKey, [targetSide]: mainKey }
        if (!latest.sideSessionKey) patch.sideSessionKey = targetSide
        if (!latest.threads[targetSide]) {
          patch.threads = {
            ...latest.threads,
            [targetSide]: emptyThread(latest.workspace?.path, 'default', true)
          }
        }
      }
      return patch
    })
    return storedRef
  },

  removeSideReference(idOrSideKey, sideKeyOrId) {
    const state = get()
    let id: string
    let rawSide: string | undefined
    if (sideKeyOrId === undefined) {
      id = idOrSideKey
      rawSide = state.sideSessionKey
    } else if (
      isSideKeyInState(sideKeyOrId, state) ||
      sideKeyOrId in state.sideQuotes ||
      threadKey(sideKeyOrId) in state.sideQuotes
    ) {
      id = idOrSideKey
      rawSide = sideKeyOrId
    } else if (
      isSideKeyInState(idOrSideKey, state) ||
      idOrSideKey in state.sideQuotes ||
      threadKey(idOrSideKey) in state.sideQuotes
    ) {
      rawSide = idOrSideKey
      id = sideKeyOrId
    } else {
      id = idOrSideKey
      rawSide = sideKeyOrId
    }
    const targetSide = rawSide ? threadKey(rawSide) : ''
    if (!targetSide) return
    const list = state.sideQuotes[targetSide]
    if (!list || list.length === 0) return
    const filtered = list.filter((ref) => ref.id !== id)
    if (filtered.length === list.length) return
    set((latest) => {
      const nextQuotes = { ...latest.sideQuotes }
      if (filtered.length === 0) delete nextQuotes[targetSide]
      else nextQuotes[targetSide] = filtered
      return { sideQuotes: nextQuotes }
    })
  },

  clearSideReferences(sideKey) {
    const raw = sideKey ?? get().sideSessionKey
    const targetSide = raw ? threadKey(raw) : ''
    if (!targetSide || !(targetSide in get().sideQuotes)) return
    set((latest) => {
      if (!(targetSide in latest.sideQuotes)) return latest
      const nextQuotes = { ...latest.sideQuotes }
      delete nextQuotes[targetSide]
      return { sideQuotes: nextQuotes }
    })
  },

  async sendSidePrompt(textOrInput, imagesOrOptions, extraOptions) {
    flushPendingDraftWrite()
    let rawText: string
    let images: { data: string; mimeType: string }[]
    let options: SendSidePromptOptions | undefined
    if (typeof textOrInput === 'string') {
      rawText = textOrInput
      if (Array.isArray(imagesOrOptions)) {
        images = imagesOrOptions
        options = extraOptions
      } else {
        options = imagesOrOptions
        images = options?.images ?? []
      }
    } else {
      rawText = textOrInput.text
      options = textOrInput
      images = textOrInput.images ?? []
    }

    const inputTrimmed = normalizeAppCommandInput(rawText.trim())
    const explicitKey = options?.sideSessionKey ? threadKey(options.sideSessionKey) : undefined
    let sideKey = explicitKey ?? (get().sideSessionKey ? threadKey(get().sideSessionKey!) : undefined)
    if (!sideKey) {
      sideKey = await get().ensureSideChatForActiveMain()
    }
    if (!sideKey) return false

    const attachedQuotes = options?.references ?? get().sideQuotes[sideKey] ?? []
    const trimmed =
      inputTrimmed ||
      (!images.length && attachedQuotes.length > 0
        ? 'Explain this referenced context from the main conversation.'
        : '')
    if (!trimmed && !images.length) return false

    // Inline shell commands (`!cmd` / `!!cmd`) run in Side Chat's own thread.
    if (!images.length && trimmed.startsWith('!')) {
      const excludeFromContext = trimmed.startsWith('!!')
      const command = (excludeFromContext ? trimmed.slice(2) : trimmed.slice(1)).trim()
      if (!command) {
        get().showToast(
          excludeFromContext ? 'Type a shell command after !!' : 'Type a shell command after !',
          'warning'
        )
        return false
      }
      return get().runInlineBash(command, excludeFromContext, sideKey)
    }

    // `/image [prompt]` toggles image generation on the Side Chat composer.
    const imageCommand = /^\/image(?:\s+([\s\S]*))?$/i.exec(trimmed)
    if (imageCommand) {
      const arg = (imageCommand[1] ?? '').trim()
      window.dispatchEvent(
        new CustomEvent<{ prompt: string; off?: boolean; target?: 'main' | 'side' }>('pi:enter-image-mode', {
          detail:
            arg.toLowerCase() === 'off'
              ? { prompt: '', off: true, target: 'side' }
              : { prompt: arg, target: 'side' }
        })
      )
      return true
    }

    // `/compact [instructions]` compacts Side Chat's own session context.
    const compactCommand = /^\/compact(?:\s+([\s\S]*))?$/i.exec(trimmed)
    if (!images.length && compactCommand) {
      return get().compact((compactCommand[1] ?? '').trim() || undefined, sideKey)
    }

    // Main-only session-tree / sidebar-list management commands stay scoped to Main.
    if (
      !images.length &&
      /^\/(?:branch|duplicate|new|side|tree|name|copy|export)(?:\s|$)/i.test(trimmed)
    ) {
      get().showToast('This command is only available in the main conversation', 'warning')
      return false
    }

    if (!images.length) {
      const sideUiCommand = APP_COMMANDS.find(
        (command) =>
          command.source === 'app' &&
          !command.takesArgument &&
          trimmed === `/${command.name}` &&
          ['changes', 'files', 'terminal', 'mcp', 'commit'].includes(command.name)
      )
      if (sideUiCommand) {
        await get().runAppCommand(sideUiCommand.name)
        return true
      }
    }

    const image = options?.image
    const sendKind = options?.kind ?? 'followUp'
    const isImagePrompt = Boolean(image && (trimmed || images.length > 0) && !trimmed.startsWith('/'))
    const promptMessage = isImagePrompt
      ? trimmed || 'Create a refined variation based on the attached reference image.'
      : trimmed

    const sentRefIds = new Set(attachedQuotes.map((ref) => ref.id))
    const stateSnapshot = get()
    const parentRaw = stateSnapshot.sideParentByKey[sideKey] ?? viewKeyOf(stateSnapshot)
    const canonicalParent = parentRaw ? threadKey(parentRaw) : ''
    const cwd =
      stateSnapshot.threads[sideKey]?.status.cwd ??
      (canonicalParent ? stateSnapshot.threads[canonicalParent]?.status.cwd : undefined) ??
      stateSnapshot.workspace?.path

    const update = bindSet(set, get, sideKey)
    const ownGet = bindGet(get, sideKey)
    const payload: Record<string, unknown> = { message: promptMessage, streamingBehavior: sendKind }
    if (images.length) payload.images = images
    pinScrollToBottom(sideKey)

    const pendingPrompt: UserItem = {
      id: nextId('user'),
      kind: 'user',
      text: promptMessage,
      images: images ?? [],
      timestamp: Date.now(),
      order: nextOrder(),
      pending: true,
      ...(attachedQuotes.length > 0 ? { sideRefs: attachedQuotes } : {})
    }
    rememberQueuedPrompt(sideKey, pendingPrompt)
    // The interjection is visible at once, for the same reason as in the main
    // conversation: Pi can hold its answer while a settle handler runs, and a
    // message that appears only after that answer reads as a vanishing prompt.
    // A side run with nothing on screen yet has no turn to fold into, so the
    // first prompt opens one instead of turning into an interjection.
    // An image prompt is never an interjection, whatever kind the caller sent:
    // its options travel with the run it opens (`/desktop-image` sets the turn
    // up), and a steer would be folded into a run that already started.
    const showInterjection =
      !isImagePrompt && paintsInterjection(ownGet().threads[threadKey(sideKey)], sendKind)
    update((state) => ({
      error: undefined,
      isStreaming: true,
      submitSeq: (state.submitSeq ?? 0) + 1,
      run: state.run.settled
        ? { phase: 'queued', turns: 0, settled: false, awaitingPrompt: true }
        : state.run,
      items:
        showInterjection && !state.items.some((item) => item.id === pendingPrompt.id)
          ? [...state.items, { ...pendingPrompt, steering: true }]
          : state.items,
      status: { ...state.status, cwd: state.status.cwd ?? cwd }
    }))

    const settleIfCancelledBeforeSend = (cancelled = false): boolean => {
      const { run } = ownGet()
      if (!cancelled && run.phase !== 'aborting' && run.outcome !== 'aborted') return false
      forgetQueuedPrompt(sideKey!, pendingPrompt.id)
      update((state) => ({
        items: clearPendingPrompts(state.items, pendingPrompt.id),
        ...(!run.settled && !run.runId
          ? {
              cwdWait: undefined,
              isStreaming: false,
              run: { ...state.run, phase: 'idle' as const, settled: true, outcome: 'aborted' as const }
            }
          : {})
      }))
      return true
    }

    let liveSideKey = sideKey
    try {
      liveSideKey = await get().ensureRuntime(sideKey, 'side-prompt-send')
      if (settleIfCancelledBeforeSend()) return false
      const liveParentKey =
        get().sideParentByKey[liveSideKey] ??
        (canonicalParent ? threadKey(canonicalParent) : viewKeyOf(get()))
      if (typeof window.pi?.sideChat?.stagePrompt === 'function') {
        await window.pi.sideChat.stagePrompt({
          sideSessionKey: liveSideKey,
          parentSessionKey: liveParentKey,
          references: attachedQuotes
        })
      }
      if (attachedQuotes.length > 0) {
        stageSideTurnRefs(liveSideKey, attachedQuotes, promptMessage)
      }
      if (isImagePrompt && image) {
        const setup = await tracedRpc<{ cancelled?: boolean }>(
          liveSideKey,
          'prompt',
          {
            message: `/desktop-image ${JSON.stringify({
              id: pendingPrompt.id,
              prompt: promptMessage,
              model: image.model,
              size: image.size,
              quality: image.quality,
              n: image.count,
              references: images.length
            })}`
          },
          30_000,
          'image-params'
        )
        if (settleIfCancelledBeforeSend(setup?.cancelled)) {
          if (!setup?.cancelled) {
            await tracedRpc(
              liveSideKey,
              'prompt',
              { message: `/desktop-image ${JSON.stringify({ cancel: pendingPrompt.id })}` },
              5_000,
              'image-params-cancel'
            ).catch(() => {})
          }
          return false
        }
        void get().updateSettings({
          imageModel: image.model,
          imageSize: image.size,
          imageQuality: image.quality
        })
      }
      if (payload.streamingBehavior === 'followUp') rememberClientFollowUp(liveSideKey, String(payload.message))
      const result = await tracedRpc<{ disposition?: string; cancelled?: boolean }>(
        liveSideKey,
        'prompt',
        payload,
        900_000,
        'side-prompt-send'
      )
      const canSettlePreRun = (run: RunState) =>
        run.phase === 'queued' || (run.phase === 'aborting' && !run.runId)
      const settlePreRun = (run: RunState): RunState => ({
        ...run,
        phase: 'idle',
        settled: true,
        ...(run.phase === 'aborting' ? { outcome: 'aborted' as const } : {})
      })
      if (result?.disposition === 'handled') {
        forgetQueuedPrompt(liveSideKey, pendingPrompt.id)
        if (payload.streamingBehavior === 'followUp') forgetClientFollowUp(liveSideKey, String(payload.message))
        const isModeCommand = /^\/(?:plan|goal|swarm|plugin)(?:\s|$)/.test(trimmed)
        update((state) => {
          const shouldSettle =
            canSettlePreRun(state.run) || (result.cancelled && state.run.phase === 'aborting')
          const items = clearPendingPrompts(state.items, pendingPrompt.id)
          return {
            cwdWait: undefined,
            isStreaming: shouldSettle ? false : state.isStreaming,
            run: shouldSettle ? settlePreRun(state.run) : state.run,
            items: result.cancelled || isModeCommand
              ? items
              : applyEvent(items, {
                  type: 'client_notice',
                  level: 'info',
                  text: translate('Pi accepted {input}', state.settings.language).replace('{input}', () => trimmed)
                })
          }
        })
      } else if (result?.disposition === 'started') {
        forgetQueuedPrompt(liveSideKey, pendingPrompt.id)
        if (payload.streamingBehavior === 'followUp') forgetClientFollowUp(liveSideKey, String(payload.message))
        const startedAt = Date.now()
        const startedMonotonicAt = monotonicNow()
        update((state) => ({
          cwdWait: undefined,
          run:
            state.run.phase === 'queued'
              ? {
                  ...state.run,
                  phase: 'working',
                  startedAt: state.run.startedAt ?? startedAt,
                  startedMonotonicAt: state.run.startedMonotonicAt ?? startedMonotonicAt
                }
              : state.run
        }))
      } else if (result?.disposition === 'queued') {
        forgetQueuedPrompt(liveSideKey, pendingPrompt.id)
      } else {
        forgetQueuedPrompt(liveSideKey, pendingPrompt.id)
        if (payload.streamingBehavior === 'followUp') forgetClientFollowUp(liveSideKey, String(payload.message))
        update((state) => {
          const shouldSettle = canSettlePreRun(state.run)
          return {
            cwdWait: undefined,
            isStreaming: shouldSettle ? false : state.isStreaming,
            run: shouldSettle ? settlePreRun(state.run) : state.run,
            items: clearPendingPrompts(state.items, pendingPrompt.id)
          }
        })
      }
      const accepted =
        result?.disposition === 'started' ||
        result?.disposition === 'queued' ||
        (result?.disposition === 'handled' && result.cancelled !== true)
      if (accepted) {
        if (sentRefIds.size > 0) {
          const currentSide = threadKey(liveSideKey)
          set((latest) => {
            const nextQuotes = { ...latest.sideQuotes }
            let changed = false
            for (const candidate of new Set([sideKey!, liveSideKey, currentSide])) {
              const existing = nextQuotes[candidate]
              if (!existing) continue
              const remaining = existing.filter((ref) => !sentRefIds.has(ref.id))
              if (remaining.length === existing.length) continue
              changed = true
              if (remaining.length === 0) delete nextQuotes[candidate]
              else nextQuotes[candidate] = remaining
            }
            return changed ? { sideQuotes: nextQuotes } : latest
          })
        }
      } else {
        clearStagedSideTurnRefs(liveSideKey)
      }
      return accepted
    } catch (error) {
      clearStagedSideTurnRefs(liveSideKey)
      forgetQueuedPrompt(liveSideKey, pendingPrompt.id)
      if (payload.streamingBehavior === 'followUp') forgetClientFollowUp(liveSideKey, String(payload.message))
      update((state) => {
        const shouldSettle =
          state.run.phase === 'queued' || (state.run.phase === 'aborting' && !state.run.runId)
        return {
          cwdWait: undefined,
          error: state.run.phase === 'aborting' || state.run.outcome === 'aborted' ? state.error : messageOf(error),
          isStreaming: shouldSettle ? false : state.isStreaming,
          run: shouldSettle
            ? {
                ...state.run,
                phase: 'idle',
                settled: true,
                ...(state.run.phase === 'aborting' ? { outcome: 'aborted' as const } : {})
              }
            : state.run,
          items: clearPendingPrompts(state.items, pendingPrompt.id)
        }
      })
      return false
    }
  },

  async handoffSideToMain({ sideSessionKey: inputSideKey, text, mode }) {
    const cleaned = text.trim()
    if (!cleaned) return 'noop'
    const state = get()
    const sourceSide = inputSideKey
      ? threadKey(inputSideKey)
      : state.sideSessionKey
        ? threadKey(state.sideSessionKey)
        : ''
    // Clearing or removing a side chat can leave an old card without a binding.
    const parentKey = state.sideParentByKey[sourceSide]
    if (!parentKey) return 'noop'
    const mainKey = threadKey(parentKey)

    if (mode === 'draft-append' || mode === 'draft-replace') {
      get().insertIntoComposer(cleaned, mode === 'draft-replace' ? 'replace' : 'append', mainKey)
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new CustomEvent('pi:focus-composer', { detail: { target: 'main' } }))
      }
      return 'inserted'
    }

    const { isStreaming, run } = bindGet(get, mainKey)()
    if (run.phase === 'aborting' || (!isStreaming && run.settled)) return 'noop'

    // A normal prompt with streamingBehavior can start a run if Pi is idle.
    // This is a second door into Pi's follow-up queue, so the prompt it queues
    // is owned by this client exactly like a composer follow-up.
    try {
      rememberClientFollowUp(mainKey, cleaned)
      const result = await tracedRpc<{ disposition?: string }>(
        mainKey, 'follow_up', { message: cleaned }, undefined, 'side-handoff'
      )
      if (result?.disposition !== 'queued') {
        forgetClientFollowUp(mainKey, cleaned)
        return 'noop'
      }
    } catch (error) {
      forgetClientFollowUp(mainKey, cleaned)
      bindSet(set, get, mainKey)({ error: messageOf(error) })
      return 'noop'
    }
    pinScrollToBottom(mainKey)
    get().showToast('Queued for the next turn in main chat')
    return 'queued'
  },

  submittingDrafts: {},
  async submitComposerDraft(sessionKey, submission) {
    const { draft, text, kind, imageOptions, sendImage } = submission
    const key = threadKey(sessionKey)
    const state = get()
    const isActiveMain = !key || key === threadKey(viewKeyOf(state))
    const isActiveSide = Boolean(key && state.sideSessionKey && key === threadKey(state.sideSessionKey))
    if (!isActiveMain && !isActiveSide) return false
    const client = composerClientKey(state, key)
    // The thread this prompt is about may not exist yet (the first Side Chat
    // prompt is what creates one), so the guard asks the same tolerant question
    // the box does: a held Enter must not slip through as a second send.
    if (submittingDraftFor(state, key)) return false
    // The box leaves the reader's words behind the moment those words are on
    // screen, whichever surface they were typed on. Both are asked the same
    // question — the idle send paints its bubble, a steer paints an
    // interjection — because a Side Chat prompt waits behind the working folder
    // exactly like a main one, and its box used to hold the text for as long as
    // Pi took to answer the send (minutes on a busy folder).
    const thread = state.threads[key]
    const showsAtOnce = paintsInterjection(thread, kind) || previewsIdleSend(key, thread, text.trim())
    const pending = showsAtOnce
      ? { ...submission, nextDraft: composerDraftAfterSend(draft, text, imageOptions) }
      : submission
    set({ submittingDrafts: { ...state.submittingDrafts, [client]: pending } })
    try {
      const images = draft.images.map(({ data, mimeType }) => ({ data, mimeType }))
      const accepted = isActiveSide
        ? await get().sendSidePrompt(text, images, { sideSessionKey: key, kind, image: sendImage })
        : await get().send(text, images, kind, sendImage)
      if (accepted && key && get().drafts[threadKey(key)] === draft) {
        get().updateDraft(key, () => composerDraftAfterSend(draft, text, imageOptions))
        flushPendingDraftWrite()
      }
      return accepted
    } catch (error) {
      bindSet(set, get, key)({ error: messageOf(error) })
      return false
    } finally {
      set((current) => {
        const submittingDrafts = { ...current.submittingDrafts }
        delete submittingDrafts[client]
        return { submittingDrafts }
      })
    }
  },

  async send(text, images, kind = 'steer', image) {
    flushPendingDraftWrite()
    const trimmed = normalizeAppCommandInput(text.trim())
    if (!trimmed && !images.length) return false
    // `!cmd` and `!!cmd` run a shell command inline via Pi's `bash` RPC.
    // `!cmd` enters the model's context; `!!cmd` stays out of context.
    if (!images.length && trimmed.startsWith('!')) {
      const excludeFromContext = trimmed.startsWith('!!')
      const command = (excludeFromContext ? trimmed.slice(2) : trimmed.slice(1)).trim()
      if (!command) {
        get().showToast(
          excludeFromContext ? 'Type a shell command after !!' : 'Type a shell command after !',
          'warning'
        )
        return false
      }
      return get().runInlineBash(command, excludeFromContext)
    }
    // `/name <text>` renames the conversation instead of reaching the agent.
    if (trimmed === '/name' && !images.length) {
      get().showToast('Type the new name after /name', 'warning')
      return false
    }
    const rename = /^\/name\s+([\s\S]+)$/.exec(trimmed)
    if (rename && !images.length) return get().renameSession(rename[1].trim())
    // `/side [question]` opens Side Chat (and asks the question when provided)
    // without touching or booting the main conversation's runtime.
    const sideCommand = /^\/side(?:\s+([\s\S]*))?$/i.exec(trimmed)
    if (sideCommand && !images.length) {
      const arg = (sideCommand[1] ?? '').trim()
      if (get().deskPage !== null) get().setDeskPage(null)
      dispatchOpenSideChat(
        arg
          ? { mode: 'open', focus: true, prompt: arg, autoSubmit: true }
          : { mode: 'open', focus: true }
      )
      return true
    }
    // `/image [prompt]` is the composer's shortcut into its image mode: the
    // controls and the prompt belong to the chat box, not to a side panel.
    const imageCommand = /^\/image(?:\s+([\s\S]*))?$/i.exec(trimmed)
    if (imageCommand) {
      const arg = (imageCommand[1] ?? '').trim()
      window.dispatchEvent(
        new CustomEvent<{ prompt: string; off?: boolean }>('pi:enter-image-mode', {
          detail: arg.toLowerCase() === 'off' ? { prompt: '', off: true } : { prompt: arg }
        })
      )
      return true
    }
    // `/compact [instructions]` summarises the main conversation. Pi's own
    // terminal accepts instructions after the command; the exact-match app
    // command below does not, so `/compact focus on X` used to fall through
    // and reach the model as an ordinary prompt instead of compacting.
    const compactCommand = /^\/compact(?:\s+([\s\S]*))?$/i.exec(trimmed)
    if (compactCommand && !images.length) {
      // A refused compaction (nothing to compact, an extension owns it) keeps
      // the staged command in the box, as the Side Chat path does.
      return get().compact((compactCommand[1] ?? '').trim() || undefined)
    }
    // App commands are client features, not Pi slash commands. Typing one is
    // the same request as picking it from the palette.
    if (!images.length) {
      const appCommand = APP_COMMANDS.find(
        (command) => command.source === 'app' && !command.takesArgument && trimmed === `/${command.name}`
      )
      if (appCommand) {
        await get().runAppCommand(appCommand.name)
        return true
      }
    }
    const state = get()
    let key = viewKeyOf(state)
    if (state.pendingWorktree && !conversationStarted(state.items)) {
      if (state.workspace?.path && state.git?.isRepo) {
        const target = await createWorktreeForSessionStart(get, state.workspace.path)
        if (!target) return false
        key = target
      } else {
        state.setPendingWorktree(false)
      }
    }
    if (!key) {
      const draftId = mintDraft()
      const thread = emptyThread(get().workspace?.path, draftMode(get().settings), true)
      persistDraftSnapshot(get(), get().drafts, draftId)
      set({
        draftId,
        threads: { ...get().threads, [draftId]: thread },
        activeSessionFile: undefined,
        hydratingSessionFile: undefined,
        ...projectThread(thread)
      })
      key = draftId
    }
    return get().sendPrompt(key, trimmed, images, kind, image)
  },

  async sendPrompt(key, trimmed, images, kind, image) {
    const update = bindSet(set, get, key)
    const ownGet = bindGet(get, key)
    const active = get()
    const view = ownGet()
    // A prompt sent after an edit moves the branch on: the rewind can no
    // longer be taken back without dropping this message.
    if (view.rewindUndo) update({ rewindUndo: undefined })
    const cwd = threadKey(viewKeyOf(active)) === threadKey(key) ? active.workspace?.path : undefined
    const message = image && !trimmed && images.length
      ? 'Create a refined variation based on the attached reference image.'
      : trimmed
    const payload: Record<string, unknown> = { message, streamingBehavior: kind }
    if (images.length) payload.images = images
    pinScrollToBottom(key)
    // A fresh chat can spend seconds starting Pi. Put the first prompt on
    // screen with the queued run, before ensureRuntime, and reuse its id if
    // the folder lock also reports a wait.
    const opening = opensDraft(key, view.threads[key], trimmed)
    const previews = previewsIdleSend(key, view.threads[key], trimmed)
    const pendingPrompt: UserItem = {
      id: nextId('user'),
      kind: 'user',
      text: message,
      images: images ?? [],
      timestamp: Date.now(),
      order: nextOrder(),
      pending: true,
      ...(previews ? { opening: true } : {})
    }
    rememberQueuedPrompt(key, pendingPrompt)
    // An interjection stands in the conversation from the moment it leaves the
    // box. Pi's answer can be late — a prompt sent while an `agent_settled`
    // handler runs is deferred until that handler returns, and a throttle retry
    // sleeps there for minutes — and the reader who typed into a working
    // conversation must not watch their words land in neither the box nor the
    // transcript. Pi's `message_start` replaces this bubble through
    // `findPendingUser`; every path that never sends it clears the pending item.
    // A run with nothing on screen yet has no turn to fold into, so its prompt
    // opens one instead of being marked an interjection.
    const showInterjection = paintsInterjection(view.threads[key], kind)
    const preview = showInterjection ? { ...pendingPrompt, steering: true } : previews ? pendingPrompt : undefined
    update((state) => ({
      error: undefined,
      isStreaming: true,
      submitSeq: (state.submitSeq ?? 0) + 1,
      run: state.run.settled
        ? { phase: 'queued', turns: 0, settled: false, awaitingPrompt: true }
        : state.run,
      items: preview && !state.items.some((item) => item.id === preview.id)
        ? [...state.items, preview]
        : state.items,
      status: { ...state.status, cwd: state.status.cwd ?? cwd }
    }))
    const settleIfCancelledBeforeSend = (cancelled = false): boolean => {
      const { run } = ownGet()
      if (!cancelled && run.phase !== 'aborting' && run.outcome !== 'aborted') return false

      forgetQueuedPrompt(key, pendingPrompt.id)
      update((state) => ({
        // The prompt is refused before it is sent, so its bubble goes with it.
        items: clearPendingPrompts(state.items, pendingPrompt.id),
        // If Stop landed during setup before Pi opened a run, no agent_settled
        // event will arrive to take this conversation out of the aborting phase.
        ...(!run.settled && !run.runId
          ? {
              cwdWait: undefined,
              isStreaming: false,
              run: { ...state.run, phase: 'idle' as const, settled: true, outcome: 'aborted' as const }
            }
          : {})
      }))
      return true
    }
    // Model selection, thinking level and retry setup still precede the
    // prompt. The command and model lists can wait for Pi's acknowledgement.
    const clientKey = composerClientKey(view, key)
    const reads = opening ? { requested: false } : undefined
    if (reads) firstPromptReads.set(clientKey, reads)
    try {
      // Submit to an idle Pi while React paints the send. A cold conversation,
      // a pending selection or an interjection still needs the normal setup.
      let submitted: { disposition?: string; cancelled?: boolean } | null = null
      const warmDraft = opening && key.startsWith('draft:') && prewarmOnlyRuntimes.has(key)
      const warmSession = view.run.settled && !view.isStreaming && view.status.phase === 'ready' &&
        view.status.sessionFile === key && key.endsWith('.jsonl') && !/^[!/]/.test(trimmed)
      if ((warmDraft || warmSession) && !isSideKeyInState(key, active) &&
          !image && !images.length && retryArmed.has(key) &&
          !hasRuntimeEnsure(key) && !pendingModelSelections.has(key) && !pendingThinkingSelections.has(key) &&
          !agentSettingSelectionsInFlight.has(key) && typeof window.pi.runtime.promptPrewarmed === 'function') {
        if (settleIfCancelledBeforeSend()) return false
        if (scheduledPrewarmKey === key) cancelScheduledPrewarm()
        const adopted = prewarmOnlyRuntimes.delete(key)
        if (reads) reads.requested = true
        if (kind === 'followUp') rememberClientFollowUp(key, message)
        submitted = await window.pi.runtime.promptPrewarmed(key, view.status.cwd ?? cwd ?? '', message, kind)
        if (submitted === null) {
          if (kind === 'followUp') forgetClientFollowUp(key, message)
          if (settleIfCancelledBeforeSend()) return false
          if (adopted && !reads) prewarmOnlyRuntimes.add(threadKey(key))
        } else if (adopted && !reads) {
          refreshRuntimeDetails(get(), threadKey(key), true)
        }
      }
      if (submitted === null) {
        await get().ensureRuntime(key, 'prompt-send')
        if (settleIfCancelledBeforeSend()) return false
      }
      // The image controls live in the composer, the tool lives in Pi: hand the
      // chosen options to the task-mode extension first, so the run that the
      // user's prompt starts is the one those options apply to.
      if (image && (trimmed || images.length > 0) && !trimmed.startsWith('/')) {
        const setup = await tracedRpc<{ cancelled?: boolean }>(
          threadKey(key),
          'prompt',
          {
            message: `/desktop-image ${JSON.stringify({
              id: pendingPrompt.id,
              prompt: message,
              model: image.model,
              size: image.size,
              quality: image.quality,
              n: image.count,
              references: images.length
            })}`
          },
          30_000,
          'image-params'
        )
        if (settleIfCancelledBeforeSend(setup?.cancelled)) {
          if (!setup?.cancelled) {
            await tracedRpc(
              threadKey(key),
              'prompt',
              { message: `/desktop-image ${JSON.stringify({ cancel: pendingPrompt.id })}` },
              5_000,
              'image-params-cancel'
            ).catch(() => {})
          }
          return false
        }
        void get().updateSettings({
          imageModel: image.model,
          imageSize: image.size,
          imageQuality: image.quality
        })
      }
      // Pi holds a follow-up in its queue as the text it was given (and its
      // own delivery matches queued entries by that text), so the sent text
      // is what tells this message apart from one an extension injected into
      // the same queue. Recorded before the request: a prompt can wait at the
      // folder gate and be cleared by a recall before Pi ever answers.
      if (submitted === null && payload.streamingBehavior === 'followUp') rememberClientFollowUp(key, String(payload.message))
      // An extension command can block on a dialog, and Pi only answers the
      // prompt once the command is done. The deadline has to outlast that.
      const result = submitted !== null ? submitted : await tracedRpc<{ disposition?: string; cancelled?: boolean }>(
        threadKey(key),
        'prompt',
        payload,
        900_000,
        'prompt-send'
      )
      // Pi reports what it did with the prompt: `handled` means an extension
      // or input handler consumed it (the handler may send a separate prompt),
      // `started` means Pi accepted it for a run, and `queued` means Pi is
      // holding it for a run that is already going. The phase has to
      // follow that answer rather than stay on the optimistic `queued`.
      // If the user clicked Stop before Pi opened a run (`!run.runId`), no
      // `agent_settled` event will ever arrive, so settle it here as aborted.
      const canSettlePreRun = (run: RunState) =>
        run.phase === 'queued' || (run.phase === 'aborting' && !run.runId)
      const settlePreRun = (run: RunState): RunState => ({
        ...run,
        phase: 'idle',
        settled: true,
        ...(run.phase === 'aborting' ? { outcome: 'aborted' as const } : {})
      })
      if (result?.disposition === 'handled') {
        forgetQueuedPrompt(key, pendingPrompt.id)
        if (payload.streamingBehavior === 'followUp') forgetClientFollowUp(key, String(payload.message))
        const isModeCommand = /^\/(?:plan|goal|swarm|plugin)(?:\s|$)/.test(trimmed)
        update((state) => {
          const shouldSettle =
            canSettlePreRun(state.run) || (result.cancelled && state.run.phase === 'aborting')
          const items = clearPendingPrompts(state.items, pendingPrompt.id)
          return {
            cwdWait: undefined,
            isStreaming: shouldSettle ? false : state.isStreaming,
            run: shouldSettle ? settlePreRun(state.run) : state.run,
            // Mode shortcuts publish their own status and can send the task as
            // a separate user message. Its events can arrive on either side of
            // the command response.
            items: result.cancelled || isModeCommand
              ? items
              : applyEvent(items, {
                  type: 'client_notice',
                  level: 'info',
                  text: translate('Pi accepted {input}', state.settings.language).replace('{input}', () => trimmed)
                })
          }
        })
      } else if (result?.disposition === 'started') {
        // A run is opening. `agent_start` confirms it; until then this is the
        // truth, and it keeps the row from reading "Queued" for a run that is
        // already on its way.
        forgetQueuedPrompt(key, pendingPrompt.id)
        if (payload.streamingBehavior === 'followUp') forgetClientFollowUp(key, String(payload.message))
        const startedAt = Date.now()
        const startedMonotonicAt = monotonicNow()
        update((state) => ({
          cwdWait: undefined,
          run:
            state.run.phase === 'queued'
              ? {
                  ...state.run,
                  phase: 'working',
                  startedAt: state.run.startedAt ?? startedAt,
                  startedMonotonicAt: state.run.startedMonotonicAt ?? startedMonotonicAt
                }
              : state.run
        }))
      } else if (result?.disposition === 'queued') {
        // Pi is holding the prompt for the run that is already going. It will
        // echo it back in `message_start` once its current step ends, and until
        // then the reader's own words stand in the turn they interrupted: an
        // interjection belongs in the conversation, not behind a queue card
        // above the box. The bubble is `steering`, so the transcript folds it
        // into that turn instead of opening a new one.
        forgetQueuedPrompt(key, pendingPrompt.id)
        if (payload.streamingBehavior === 'steer' && !ownGet().run.settled) {
          // The bubble went into the transcript with the send; this only covers
          // a send that was made against a settled run (and so had none) while
          // Pi decided to hold it. A run that settled while the answer was in
          // flight has already closed the conversation's turn and may have
          // cleared the queue: a bubble added after that could stand for text
          // the stop put back in the composer.
          const items = ownGet().items
          if (!items.some((item) => item.id === pendingPrompt.id)) {
            update({ items: [...items, { ...pendingPrompt, steering: true }] })
          }
        }
      } else {
        // No run was opened and Pi did not say it queued the message, so the
        // optimistic phase must not be left standing. Nothing will echo the
        // prompt back, so its waiting bubble goes too.
        forgetQueuedPrompt(key, pendingPrompt.id)
        if (payload.streamingBehavior === 'followUp') forgetClientFollowUp(key, String(payload.message))
        update((state) => {
          const shouldSettle = canSettlePreRun(state.run)
          return {
            cwdWait: undefined,
            isStreaming: shouldSettle ? false : state.isStreaming,
            run: shouldSettle ? settlePreRun(state.run) : state.run,
            items: clearPendingPrompts(state.items, pendingPrompt.id)
          }
        })
      }
      return result?.disposition === 'started' || result?.disposition === 'queued' ||
        (result?.disposition === 'handled' && result.cancelled !== true)
    } catch (error) {
      // An unconfirmed prompt must not leave its optimistic queue state open.
      forgetQueuedPrompt(key, pendingPrompt.id)
      if (payload.streamingBehavior === 'followUp') forgetClientFollowUp(key, String(payload.message))
      update((state) => {
        const shouldSettle =
          state.run.phase === 'queued' || (state.run.phase === 'aborting' && !state.run.runId)
        return {
          cwdWait: undefined,
          error: state.run.phase === 'aborting' || state.run.outcome === 'aborted' ? state.error : messageOf(error),
          isStreaming: shouldSettle ? false : state.isStreaming,
          run: shouldSettle
            ? {
                ...state.run,
                phase: 'idle',
                settled: true,
                ...(state.run.phase === 'aborting' ? { outcome: 'aborted' as const } : {})
              }
            : state.run,
          items: clearPendingPrompts(state.items, pendingPrompt.id)
        }
      })
      return false
    } finally {
      if (reads && firstPromptReads.get(clientKey) === reads) {
        firstPromptReads.delete(clientKey)
        const owner = threadKey(key)
        if (reads.requested && get().threads[owner]?.clientKey === clientKey) {
          refreshRuntimeDetails(get(), owner, !owner.startsWith('draft:'))
        }
      }
    }
  },

  async runInlineBash(command, excludeFromContext = false, sessionKey) {
    const trimmed = command.trim()
    if (!trimmed) return false
    const id = `inline-bash-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    // Events that were still waiting for a frame belong to the conversation
    // before this command; they must not land after it.
    let owner = sessionKey !== undefined ? sessionKey : viewKeyOf(get())
    if (!owner) {
      const draftId = mintDraft()
      const thread = emptyThread(get().workspace?.path, draftMode(get().settings), true)
      persistDraftSnapshot(get(), get().drafts, draftId)
      set({
        draftId,
        threads: { ...get().threads, [draftId]: thread },
        activeSessionFile: undefined,
        hydratingSessionFile: undefined,
        ...projectThread(thread)
      })
      owner = draftId
    }
    const ownerKey = threadKey(owner)
    drainPending(ownerKey)
    const update = bindSet(set, get, owner)
    const ownGet = bindGet(get, owner)
    const startedAt = Date.now()
    const entry: ThreadItem = {
      id,
      kind: 'bash',
      command: trimmed,
      output: '',
      excludeFromContext,
      // The command's timing is live-only: the persisted bash message records
      // how it ended but not when it began.
      startedAt,
      timestamp: startedAt,
      order: nextOrder()
    }
    let startedBashRun = false
    pinScrollToBottom(owner)
    update((state) => {
      if (state.run.settled) startedBashRun = true
      return {
        items: [...state.items, entry],
        error: undefined,
        isStreaming: true,
        submitSeq: (state.submitSeq ?? 0) + 1,
        run: state.run.settled ? { phase: 'queued', turns: 0, settled: false } : state.run,
        status: { ...state.status, cwd: state.status.cwd ?? get().workspace?.path }
      }
    })
    let countedKey: string | undefined
    try {
      const key = await get().ensureRuntime(owner, 'inline-bash')
      if (ownGet().run.phase === 'aborting' || ownGet().run.outcome === 'aborted') {
        if (startedBashRun && !ownGet().run.settled && !ownGet().run.runId) {
          update((state) => ({
            cwdWait: undefined,
            isStreaming: false,
            run: { ...state.run, phase: 'idle', settled: true, outcome: 'aborted' },
            items: state.items.map((item) =>
              item.kind === 'bash' && item.id === id
                ? {
                    ...withBashOutput(item, item.output || 'Cancelled'),
                    exitCode: 130,
                    cancelled: true,
                    finishedAt: Date.now(),
                    durationMs: Math.max(0, Date.now() - (item.startedAt ?? startedAt))
                  }
                : item
            )
          }))
        } else {
          update((state) => ({
            items: state.items.map((item) =>
              item.kind === 'bash' && item.id === id
                ? {
                    ...withBashOutput(item, item.output || 'Cancelled'),
                    exitCode: 130,
                    cancelled: true,
                    finishedAt: Date.now(),
                    durationMs: Math.max(0, Date.now() - (item.startedAt ?? startedAt))
                  }
                : item
            )
          }))
        }
        return false
      }
      countedKey = threadKey(key)
      inlineBashCounts.set(countedKey, (inlineBashCounts.get(countedKey) ?? 0) + 1)
      if (startedBashRun && ownGet().run.phase === 'queued') {
        update((state) =>
          state.run.phase === 'queued' && !state.run.runId
            ? {
                run: {
                  ...state.run,
                  phase: 'working',
                  startedAt: state.run.startedAt ?? Date.now(),
                  startedMonotonicAt: state.run.startedMonotonicAt ?? monotonicNow(),
                  phaseStartedAt: monotonicNow()
                }
              }
            : {}
        )
      }
      const result = await tracedRpc<{
        output?: string
        exitCode?: number
        cancelled?: boolean
        truncated?: boolean
        fullOutputPath?: string
        fullOutputError?: string
      }>(key, 'bash', { command: trimmed, id, excludeFromContext }, 600_000, 'inline-bash')
      // The last chunks may still be waiting for a paint. Apply them before
      // the authoritative reply replaces the output, including on failure.
      drainPending(owner)
      update((state) => {
        const bashOnly = startedBashRun && !state.run.settled && !state.run.runId
        return {
          items: state.items.map((item) =>
            item.kind === 'bash' && item.id === id
              ? {
                  ...withBashOutput(
                    item,
                    typeof result?.output === 'string' ? result.output : item.output
                  ),
                  exitCode: typeof result?.exitCode === 'number' ? result.exitCode : 0,
                  finishedAt: Date.now(),
                  durationMs: Math.max(0, Date.now() - (item.startedAt ?? startedAt)),
                  ...(result?.cancelled ? { cancelled: true } : {}),
                  ...(result?.truncated ? { truncated: true } : {}),
                  ...(result?.fullOutputPath ? { fullOutputPath: result.fullOutputPath } : {}),
                  ...(result?.fullOutputError ? { fullOutputError: result.fullOutputError } : {})
                }
              : item
          ),
          ...(bashOnly
            ? {
                cwdWait: undefined,
                isStreaming: false,
                run: {
                  ...state.run,
                  phase: 'idle',
                  settled: true,
                  ...(result?.cancelled ? { outcome: 'aborted' as const } : {})
                }
              }
            : {})
        }
      })
      void get().refreshState(threadKey(owner))
      if (gitBelongsToView(ownGet, get, threadKey(owner))) void get().refreshGit({ counts: false })
      return result?.cancelled !== true
    } catch (error) {
      drainPending(owner)
      const message = messageOf(error)
      update((state) => {
        const bashOnly = startedBashRun && !state.run.settled && !state.run.runId
        return {
          items: state.items.map((item) =>
            item.kind === 'bash' && item.id === id
              ? {
                  ...withBashOutput(item, item.output ? `${item.output}\n${message}` : message),
                  exitCode: 1,
                  finishedAt: Date.now(),
                  durationMs: Math.max(0, Date.now() - (item.startedAt ?? startedAt))
                }
              : item
          ),
          ...(bashOnly
            ? {
                cwdWait: undefined,
                isStreaming: false,
                run: {
                  ...state.run,
                  phase: 'idle',
                  settled: true,
                  outcome: state.run.phase === 'aborting' ? ('aborted' as const) : ('failed' as const)
                }
              }
            : {})
        }
      })
      return false
    } finally {
      if (countedKey) {
        const resolved = threadKey(countedKey)
        const remaining = (inlineBashCounts.get(resolved) ?? 1) - 1
        if (remaining <= 0) inlineBashCounts.delete(resolved)
        else inlineBashCounts.set(resolved, remaining)
      }
    }
  },

  async stop() {
    await get().stopSession(viewKeyOf(get()))
  },

  async stopSession(sessionKey) {
    // The abort is real: `abort` ends the run in Pi. What is *not* assumed
    // here is that it already happened — the run state only settles when
    // `agent_settled` says so, and anything still moving is marked aborted
    // then rather than now.
    const key = threadKey(sessionKey.trim())
    if (!key) return
    const state = get()
    const submission = state.submittingDrafts[composerClientKey(state, key)]
    const ownGet = bindGet(get, key)
    // Nothing is open, so no settle will follow. Pi answers `abort` while idle
    // but never publishes `agent_settled` for it, and the row would stay on
    // "Stopping…" with every later prompt blocked. A stop on a finished run is
    // already the state the user asked for.
    if (ownGet().run.phase === 'idle' && ownGet().run.settled) return
    const launching = ownGet().status.phase === 'starting' || hasRuntimeEnsure(key)
    const update = bindSet(set, get, key)
    update((state) => ({ run: { ...state.run, phase: 'aborting' } }))
    try {
      if (launching) {
        if (typeof window.pi.runtime.stop === 'function') {
          await window.pi.runtime.stop(threadKey(key))
        }
        queuedPromptDrafts.delete(threadKey(key))
        // The process is gone, and its queue with it.
        clearClientFollowUps(key)
        update((state) => ({
          cwdWait: undefined,
          isStreaming: false,
          run: { ...state.run, phase: 'idle', settled: true, outcome: 'aborted' },
          status: { ...state.status, phase: 'ready' },
          transport: 'connected',
          items: clearPendingPrompts(state.items)
        }))
        return
      }
      let removed: ClearedRuntimeQueue | undefined
      let clearFailure: unknown
      try {
        removed = await tracedRpc<ClearedRuntimeQueue>(
          threadKey(key),
          'clear_queue',
          undefined,
          STOP_CLEAR_QUEUE_TIMEOUT_MS,
          'user-stop'
        )
      } catch (error) {
        clearFailure = error
      }
      // A prompt still waiting for the folder lock goes back to the composer.
      queuedPromptDrafts.delete(threadKey(key))
      if (removed) {
        update((state) => ({
          ...(removed.queueError === undefined ? { queue: { steering: [], followUp: [] } } : {}),
          items: clearPendingPrompts(state.items)
        }))
        restoreCancelledPrompts(get(), key, removed, submission)
      } else {
        update((state) => ({
          items: clearPendingPrompts(state.items)
        }))
        restoreCancelledPrompts(get(), key, undefined, submission)
      }
      // A refused clear may have left the reader's prompts in Pi's queue;
      // otherwise the queue is empty and the record of what this client put
      // there has nothing left to describe.
      if (removed && removed.queueError === undefined) clearClientFollowUps(key)
      if ((inlineBashCounts.get(threadKey(key)) ?? 0) > 0 && !ownGet().run.runId) {
        void tracedRpc(threadKey(key), 'abort_bash', undefined, undefined, 'user-stop').catch(() => {})
      }
      await tracedRpc(threadKey(key), 'abort', undefined, undefined, 'user-stop')
      // Abort reached Pi cleanly; surface any queue-clear failure without
      // entering the abort-failure fallback that kills the live Pi process.
      if (clearFailure !== undefined) {
        update({ error: messageOf(clearFailure) })
      } else if (removed?.queueError !== undefined) {
        update({ error: removed.queueError })
      }
    } catch (error) {
      // The stop never reached Pi. Leaving the phase on `aborting` would keep
      // rejecting every later prompt and keep the stop button disabled for
      // the rest of the process's life.
      const ensurePending = hasRuntimeEnsure(threadKey(key))
      let fallbackStopped = false
      if (!launching && !ensurePending && typeof window.pi.runtime.stop === 'function') {
        try {
          await window.pi.runtime.stop(threadKey(key))
          fallbackStopped = true
        } catch {
          // The process may already be gone; settle from the current state below.
        }
      }
      queuedPromptDrafts.delete(threadKey(key))
      update((state) => {
        if (state.run.phase !== 'aborting') return { error: messageOf(error) }
        if (!state.run.runId && (launching || ensurePending)) {
          return {
            cwdWait: undefined,
            isStreaming: false,
            run: { ...state.run, phase: 'idle', settled: true, outcome: 'aborted' },
            items: clearPendingPrompts(state.items)
          }
        }
        if (!state.run.runId || fallbackStopped || state.transport === 'disconnected') {
          return {
            cwdWait: undefined,
            error: messageOf(error),
            isStreaming: false,
            run: { ...state.run, phase: 'idle', settled: true, outcome: 'aborted' },
            ...(fallbackStopped
              ? { status: { ...state.status, phase: 'ready' }, transport: 'connected' as const }
              : {}),
            uiRequests: [],
            uiRequest: state.uiRequest ? undefined : state.uiRequest,
            items: markAborted(clearPendingPrompts(state.items))
          }
        }
        const phase: RunPhase = state.retry
          ? 'retrying'
          : state.uiRequests.length > 0 || Boolean(state.uiRequest)
            ? 'waiting_approval'
            : state.items.some((item) => item.kind === 'tool' && item.status === 'running')
              ? 'tool_running'
              : state.isStreaming
                ? 'working'
                : 'idle'
        return {
          error: messageOf(error),
          run: {
            ...state.run,
            phase,
            ...(phase === 'idle' ? { settled: true } : {})
          }
        }
      })
    }
  },

  async stopInlineCommands(sessionKey) {
    const key = threadKey(sessionKey)
    if (!key) return
    try {
      // `abort_bash` has no id: this stops every RPC command this client started
      // in the session, and it does not touch the agent's own shell tool calls.
      await tracedRpc(key, 'abort_bash', undefined, undefined, 'user-stop-inline')
    } catch (error) {
      set({ error: messageOf(error) })
    }
  },

  async clearQueue(restoreToEditor = false, sessionKey) {
    const state = get()
    const owner = sessionKey?.trim() || viewKeyOf(state)
    const key = threadKey(owner)
    const submission = state.submittingDrafts[composerClientKey(state, key)]
    const update = bindSet(set, get, key)
    try {
      const removed = await tracedRpc<ClearedRuntimeQueue>(
        key,
        'clear_queue',
        undefined,
        undefined,
        'clear-queue'
      )
      update((state) => ({
        ...(removed?.queueError === undefined ? { queue: { steering: [], followUp: [] } } : { error: removed.queueError }),
        items: clearPendingPrompts(state.items)
      }))
      queuedPromptDrafts.delete(key)
      if (restoreToEditor) {
        restoreCancelledPrompts(get(), key, removed, submission)
      }
      // Pi's queue is empty now, so nothing this client queued is waiting.
      // A refused clear keeps the entries: the prompts may still be there.
      if (removed?.queueError === undefined) clearClientFollowUps(key)
    } catch (error) {
      update({ error: messageOf(error) })
    }
  },

  async setModel(model, options) {
    const owner = options?.sessionKey?.trim() || viewKeyOf(get())
    const key = owner ? threadKey(owner) : ''
    const lockKey = key || '__main__'
    if (agentSettingSelectionsInFlight.has(lockKey) || pendingModelSelections.get(key)?.duringStartup) {
      get().showToast('A model or reasoning change is already in progress', 'warning')
      return false
    }
    agentSettingSelectionsInFlight.add(lockKey)
    const isSide = isSideKeyInState(key, get())
    const rememberDefaults = !isSide && options?.rememberDefaults !== false
    const spec = `${model.provider}/${model.id}`
    const selection = rememberDefaults ? ++modelPreferenceSequence : modelPreferenceSequence
    // The chip answers the click, not Pi. A pick waits on a live process (a
    // five-second `runtime.has`, the command itself, and for a model Pi has not
    // heard of yet a registry refresh), and painting only after the answer made
    // every switch feel like the app was thinking. Paint first, record the
    // choice, and roll the reading back — with the error — if Pi refuses.
    const paintKey = threadKey(key)
    const previousPiState = isSide
      ? get().threads[paintKey]?.piState
      : (get().threads[paintKey]?.piState ?? (paintKey === threadKey(viewKeyOf(get())) ? get().piState : undefined))
    const hadPiState = previousPiState !== undefined
    const paintedFrom = previousPiState?.model
    const paintModel = (value: ModelInfo): void => {
      bindSet(set, get, paintKey)((state) => ({
        piState: {
          isStreaming: state.isStreaming,
          isCompacting: Boolean(state.run.compaction),
          ...state.piState,
          model: value
        }
      }))
    }
    const restorePaintedModel = (): void => {
      if (paintedFrom) {
        paintModel(paintedFrom)
        return
      }
      bindSet(set, get, paintKey)((state) => {
        if (!state.piState) return {}
        if (
          !hadPiState &&
          state.piState.thinkingLevel === undefined &&
          !state.piState.sessionId &&
          !state.piState.sessionFile
        ) {
          return { piState: undefined }
        }
        const next = { ...state.piState }
        delete next.model
        return { piState: next }
      })
    }
    paintModel(model)
    try {
      // Pi starts when a message is sent, not when a picker changes. A cold
      // conversation has no process to hear `set_model`, so store the choice
      // and let the next launch read it (draft) or `ensureRuntime` apply it
      // (a resumed session). Booting Pi here made every first switch after a
      // start feel like a cold start, because it was one.
      const running = isSide
        ? Boolean(key && typeof window.pi.runtime.has === 'function'
          ? await withTimeout(window.pi.runtime.has(key), 5_000, 'Pi did not answer. Try switching the model again.')
          : false)
        : owner && typeof window.pi.runtime.has === 'function'
          ? await withTimeout(window.pi.runtime.has(owner), 5_000, 'Pi did not answer. Try switching the model again.')
          : true
      // Speculative starts deliberately hide their "starting" status. Track
      // the actual ensure call, including a draft promoted to a session file.
      const starting = hasRuntimeEnsure(threadKey(key))
      // A conversation keeps its own model: only a Main draft — a conversation
      // that does not exist yet — writes the app default. Side Chat never
      // mutates the app default (`rememberDefaults: false`).
      const fresh = !key || key.startsWith('draft:')
      /** Record the pick so the chip, the session row and the next launch agree. */
      const rememberChoice = async (liveKey: string): Promise<void> => {
        if (isSide) {
          set((state) => ({
            sideModelOverrides: {
              ...state.sideModelOverrides,
              [liveKey]: { provider: model.provider, id: model.id, spec }
            }
          }))
          return
        }
        if (!fresh) {
          rememberSessionModel(set, liveKey, spec)
          return
        }
        if (!rememberDefaults || selection !== modelPreferenceSequence) return
        const shouldWrite = get().settings.model !== spec ||
          get().settings.provider !== model.provider
        if (!shouldWrite) return
        const settings = await withTimeout(
          window.pi.settings.patch({ provider: model.provider, model: spec }),
          8_000,
          'Saving the model selection timed out. Try again.'
        )
        if (modelPreferenceSequence === selection) {
          modelPreferenceValue = spec
          set({ settings: { ...get().settings, provider: settings.provider, model: settings.model } })
        }
      }
      if (!running && !starting) {
        // Nothing is running to hear the command: record the choice only.
        await rememberChoice(key)
        if (key && !fresh) pendingModelSelections.set(threadKey(key), {
          apply: (liveKey) => tracedRpc(
            liveKey, 'set_model', { provider: model.provider, modelId: model.id }, 5_000, 'restore-model'
          )
        })
        recordModelUse(model)
        return true
      }
      const apply = async (liveKey: string): Promise<boolean> => {
        // The pick is only "new to Pi" when neither this conversation's snapshot
        // nor the session-wide catalogue names it. Reading just the thread's own
        // list sent a `/desktop-refresh-models` prompt — a full round trip — for
        // models Pi already knew, whenever that snapshot happened to be empty.
        const knownIn = (list: readonly ModelInfo[] | undefined): boolean =>
          Boolean(list?.some((item) => item.provider === model.provider && item.id === model.id))
        const known = knownIn(get().threads[liveKey]?.models) || knownIn(get().models)
        const refreshModels = async (): Promise<boolean> => {
          const run = get().threads[threadKey(liveKey)]?.run
          if (run && !run.settled && !(starting && run.phase === 'queued' && !run.runId)) {
            get().showToast('New models can be selected when the current run finishes', 'warning')
            return false
          }
          const result = await tracedRpc<{ disposition?: string; cancelled?: boolean }>(
            liveKey, 'prompt', { message: '/desktop-refresh-models' }, 15_000, 'refresh-models'
          )
          if (result?.disposition !== 'handled' || result.cancelled) {
            throw new Error('Pi did not refresh the model list. Try switching the model again.')
          }
          return true
        }
        const needsRefresh = !starting && !known
        if (needsRefresh && !await refreshModels()) return false
        const sendModel = () => withTimeout(
          tracedRpc<ModelInfo>(threadKey(liveKey), 'set_model', { provider: model.provider, modelId: model.id }, 5_000, 'set-model'),
          5_000,
          'Pi did not acknowledge the model change. Try again.'
        )
        let confirmed: ModelInfo
        try {
          confirmed = await sendModel()
        } catch (error) {
          const stale = /unknown model|not found|unavailable|no such model/i.test(String(error ?? ''))
          if (needsRefresh || !stale) throw error
          if (!await refreshModels()) return false
          confirmed = await sendModel()
        }
        // Pi may answer with its own canonical record; it replaces the optimistic
        // paint, and a refused pick rolls back to what was on screen before.
        paintModel(confirmed?.id && confirmed.provider ? confirmed : model)
        void get().refreshState(threadKey(liveKey)).catch(() => undefined)
        await rememberChoice(threadKey(liveKey))
        recordModelUse(model)
        return true
      }
      const liveKey = threadKey(key)
      if (starting) {
        // The picker can close while the existing startup owns the request.
        pendingModelSelections.set(liveKey, {
          duringStartup: true,
          apply: async (liveKey) => {
            try {
              if (!await apply(liveKey)) throw new Error('Pi did not apply the model choice. Try switching the model again.')
            } catch (error) {
              restorePaintedModel()
              bindSet(set, get, liveKey)({ error: messageOf(error) })
              throw error
            }
          }
        })
        return true
      }
      pendingModelSelections.delete(liveKey)
      const applied = await apply(liveKey)
      // A pick that Pi never received (or refused before it could) must not
      // leave the chip wearing a model the conversation is not using.
      if (!applied) restorePaintedModel()
      return applied
    } catch (error) {
      restorePaintedModel()
      bindSet(set, get, owner)({ error: messageOf(error) })
      return false
    } finally {
      agentSettingSelectionsInFlight.delete(lockKey)
    }
  },

  async refreshModelCatalog() {
    const list = window.pi.providers?.list
    if (typeof list !== 'function') {
      // Nothing to ask: the welcome screen must still be told the answer is in.
      set({ catalogLoaded: true })
      return
    }
    const request = ++modelCatalogRequestSequence
    try {
      const profiles = await list()
      if (request !== modelCatalogRequestSequence) return
      if (Array.isArray(profiles)) {
        set({
          catalogModels: modelsFromProfiles(profiles),
          disabledModelSpecs: profiles.filter(profile => !profile.external).flatMap(profile =>
            profile.models.filter(model => model.enabled === false).map(model => `${profile.id}/${model.id}`)
          ),
          catalogLoaded: true
        })
      } else {
        set({ catalogLoaded: true })
      }
    } catch {
      /* A failed read keeps the last catalog. An empty one is what hides the picker. */
      set({ catalogLoaded: true })
    }
  },

  async setThinkingLevel(level, options) {
    const owner = options?.sessionKey?.trim() || viewKeyOf(get())
    const key = owner ? threadKey(owner) : ''
    const lockKey = key || '__main__'
    if (agentSettingSelectionsInFlight.has(lockKey)) {
      get().showToast('A model or reasoning change is already in progress', 'warning')
      return false
    }
    agentSettingSelectionsInFlight.add(lockKey)
    const isSide = isSideKeyInState(key, get())
    const rememberDefaults = !isSide && options?.rememberDefaults !== false
    const selection = rememberDefaults ? ++thinkingPreferenceSequence : thinkingPreferenceSequence
    if (rememberDefaults) thinkingPreferenceValue = level
    // The chip answers the click. A level change waits on a live process and a
    // state snapshot, and painting only after both made the effort switch read
    // as slow as the model switch used to; paint it, then confirm.
    const paintKey = threadKey(key)
    const previousPiState = isSide
      ? get().threads[paintKey]?.piState
      : (get().threads[paintKey]?.piState ?? (paintKey === threadKey(viewKeyOf(get())) ? get().piState : undefined))
    const hadPiState = previousPiState !== undefined
    const paintedLevel = previousPiState?.thinkingLevel
    const paintLevel = (value: string): void => {
      bindSet(set, get, paintKey)((state) => ({
        piState: {
          isStreaming: state.isStreaming,
          isCompacting: Boolean(state.run.compaction),
          ...state.piState,
          thinkingLevel: value
        }
      }))
    }
    const restorePaintedLevel = (): void => {
      if (paintedLevel !== undefined) {
        paintLevel(paintedLevel)
        return
      }
      bindSet(set, get, paintKey)((state) => {
        if (!state.piState) return {}
        if (
          !hadPiState &&
          state.piState.model === undefined &&
          !state.piState.sessionId &&
          !state.piState.sessionFile
        ) {
          return { piState: undefined }
        }
        const next = { ...state.piState }
        delete next.thinkingLevel
        return { piState: next }
      })
    }
    paintLevel(level)
    const liveTargetKey = key ? threadKey(key) : ''
    const previousPendingThinking = liveTargetKey ? pendingThinkingSelections.get(liveTargetKey) : undefined
    let queuedPendingThinking = false
    const hadPreviousSideThinking = Boolean(isSide && key && key in get().sideThinkingOverrides)
    const previousSideThinking = isSide && key ? get().sideThinkingOverrides[key] : undefined
    let wroteSideThinkingOverride = false
    try {
      // A cold chat has no process yet. Starting one just to store the effort
      // is what the empty card was avoiding; the next launch already reads
      // the saved level. An existing process still hears the change now.
      const running = key && typeof window.pi.runtime.has === 'function'
        ? await withTimeout(window.pi.runtime.has(key), 5_000, 'Pi did not answer. Try again.')
        : false
      const starting = Boolean(key && (get().threads[key]?.status.phase === 'starting' || hasRuntimeEnsure(threadKey(key))))
      const fresh = !key || key.startsWith('draft:')
      if (isSide) {
        if (key) {
          wroteSideThinkingOverride = true
          set((state) => ({
            sideThinkingOverrides: {
              ...state.sideThinkingOverrides,
              [key]: level
            }
          }))
        }
        if (running || starting) {
          pendingThinkingSelections.delete(key)
          const liveKey = await withTimeout(
            get().ensureRuntime(owner, 'set-thinking'),
            20_000,
            'Pi did not start in time. Try again.'
          )
          await withTimeout(
            tracedRpc(liveKey, 'set_thinking_level', { level }, undefined, 'set-thinking'),
            12_000,
            'Pi did not acknowledge the reasoning change. Try again.'
          )
          void get().refreshState(liveKey).catch(() => undefined)
          if (liveKey !== key) {
            set((state) => ({
              sideThinkingOverrides: {
                ...state.sideThinkingOverrides,
                [liveKey]: level
              }
            }))
          }
        } else if (key && !fresh) {
          pendingThinkingSelections.set(key, level)
        }
        return true
      }
      if (running) {
        if (liveTargetKey) pendingThinkingSelections.delete(liveTargetKey)
        const liveKey = await withTimeout(
          get().ensureRuntime(owner, 'set-thinking'),
          20_000,
          'Pi did not start in time. Try again.'
        )
        await withTimeout(
          tracedRpc(liveKey, 'set_thinking_level', { level }, undefined, 'set-thinking'),
          12_000,
          'Pi did not acknowledge the reasoning change. Try again.'
        )
        void get().refreshState(liveKey).catch(() => undefined)
      } else if (liveTargetKey && (starting || !fresh)) {
        pendingThinkingSelections.set(liveTargetKey, level)
        queuedPendingThinking = true
      }
      if (rememberDefaults && selection === thinkingPreferenceSequence) {
        const shouldWrite = get().settings.thinkingLevel !== level ||
          (thinkingPreferenceValue !== undefined && thinkingPreferenceValue !== level)
        thinkingPreferenceValue = level
        if (shouldWrite) {
          const settings = await withTimeout(
            window.pi.settings.patch({ thinkingLevel: level }),
            8_000,
            'Saving the reasoning selection timed out. Try again.'
          )
          if (thinkingPreferenceSequence === selection) {
            set({ settings: { ...get().settings, thinkingLevel: settings.thinkingLevel } })
          }
        }
      }
      return true
    } catch (error) {
      if (queuedPendingThinking && liveTargetKey && pendingThinkingSelections.get(liveTargetKey) === level) {
        if (previousPendingThinking !== undefined) pendingThinkingSelections.set(liveTargetKey, previousPendingThinking)
        else pendingThinkingSelections.delete(liveTargetKey)
      }
      if (wroteSideThinkingOverride && key) {
        const currentSideKey = threadKey(key)
        const keysToRestore = currentSideKey && currentSideKey !== key ? [key, currentSideKey] : [key]
        set((state) => {
          const next = { ...state.sideThinkingOverrides }
          let changed = false
          for (const targetKey of keysToRestore) {
            if (next[targetKey] !== level) continue
            if (hadPreviousSideThinking && previousSideThinking !== undefined) {
              next[targetKey] = previousSideThinking
            } else {
              delete next[targetKey]
            }
            changed = true
          }
          return changed ? { sideThinkingOverrides: next } : {}
        })
      }
      restorePaintedLevel()
      bindSet(set, get, owner)({ error: messageOf(error) })
      return false
    } finally {
      agentSettingSelectionsInFlight.delete(lockKey)
    }
  },

  /**
   * Walk through the models Pi offers.
   *
   * The same merged list feeds the picker and the shortcut, preserving Pi's
   * order while making providers saved since this process started available.
   */
  async cycleModel(direction = 1, sessionKey) {
    const state = get()
    const owner = sessionKey?.trim() || viewKeyOf(state)
    const key = owner ? threadKey(owner) : ''
    const lockKey = key || '__main__'
    if (agentSettingSelectionsInFlight.has(lockKey)) {
      get().showToast('A model or reasoning change is already in progress', 'warning')
      return
    }
    const isSide = isSideKeyInState(key, state)
    const runtimeModels = isSide ? (state.threads[key]?.models ?? []) : state.models
    const models = selectableModels(runtimeModels, state.catalogModels, state.disabledModelSpecs)
    if (models.length === 0) {
      get().showToast('Pi did not report any models', 'warning')
      return
    }
    if (models.length === 1) {
      get().showToast(
        translate('Only {model} is available', state.settings.language ?? 'en')
          .replace('{model}', () => models[0].name || models[0].id),
        'warning'
      )
      return
    }
    const selected = isSide
      ? resolveEffectiveSessionModel(state, key, models)
      : currentConversationModel(state, models)
    const current = models.findIndex((model) => model.id === selected?.id && model.provider === selected?.provider)
    // A model that is not in the list — a scoped one, say — has no place in
    // the cycle, so the walk starts at the first or the last entry.
    const start = current === -1 ? (direction === 1 ? -1 : 0) : current
    const next = models[(start + direction + models.length) % models.length]
    const changed = await get().setModel(next, {
      sessionKey: key || undefined,
      rememberDefaults: !isSide
    })
    if (changed && !pendingModelSelections.get(threadKey(key))?.duringStartup) {
      get().showToast(
        translate('Model: {model}', state.settings.language ?? 'en').replace('{model}', () => next.name || next.id)
      )
    }
  },

  async cycleThinkingLevel(direction = 1, sessionKey) {
    const state = get()
    const owner = sessionKey?.trim() || viewKeyOf(state)
    const key = owner ? threadKey(owner) : ''
    const lockKey = key || '__main__'
    if (agentSettingSelectionsInFlight.has(lockKey)) {
      get().showToast('A model or reasoning change is already in progress', 'warning')
      return
    }
    const isSide = isSideKeyInState(key, state)
    const sideThread = isSide && key ? state.threads[key] : undefined
    const piState = isSide ? sideThread?.piState : state.piState
    const levels = isSide
      ? ((sideThread?.thinkingLevels?.length ? sideThread.thinkingLevels : undefined) ??
          (!sideThread?.piState ? state.thinkingLevels : []))
      : state.thinkingLevels
    if (levels.length === 0) {
      // An empty list is a missing reading, not a verdict about the model: Pi
      // has not reported its levels for this conversation yet, and `piState`
      // existing is no evidence that it did — the picker paints the model it
      // was clicked with before Pi hears the pick. A model that cannot reason
      // comes back as `off` (the catalogue's own answer for it), so a list with
      // nothing in it must not be read as "this model has no levels".
      get().showToast('Reasoning effort can be changed once the conversation starts.', 'warning')
      return
    }
    const language = state.settings.language ?? 'en'
    if (levels.length === 1) {
      const label = localizedThinkingLevel(levels[0], language)
      get().showToast(
        translate('Reasoning effort: {level}', language).replace('{level}', () => label),
        'warning'
      )
      return
    }
    const currentLevel = isSide
      ? (resolveEffectiveThinkingLevel(state, key) ?? '')
      : (piState?.thinkingLevel ?? state.settings.thinkingLevel ?? '')
    const current = levels.indexOf(currentLevel)
    const start = current === -1 ? (direction === 1 ? -1 : 0) : current
    const next = levels[(start + direction + levels.length) % levels.length]
    const changed = await get().setThinkingLevel(next, {
      sessionKey: key || undefined,
      rememberDefaults: !isSide
    })
    if (changed) {
      get().showToast(
        translate('Reasoning effort: {level}', language).replace('{level}', () => localizedThinkingLevel(next, language))
      )
    }
  },

  async compact(instructions, sessionKey) {
    const owner = sessionKey !== undefined ? sessionKey : viewKeyOf(get())
    if (!owner) return false
    const canonical = threadKey(owner)
    const ownGet = bindGet(get, canonical)
    // A second `compact` while one is running makes Pi abort the first one,
    // which rejects it with "Compaction cancelled". Answer the second click
    // instead of turning a double click into a failure banner.
    if (ownGet().run.compaction || compactionInFlight.has(canonical)) {
      get().showToast('Context compaction is already running', 'warning')
      return false
    }
    compactionInFlight.add(canonical)
    try {
      const key = await get().ensureRuntime(owner, 'compact')
      // A live process lists the extension commands it registered. Read them
      // before asking Pi to compact: an extension that owns context (Billion-
      // Context) vetoes `session_before_compact`, so a native compact could
      // only ever come back as "Compaction cancelled".
      await get().refreshCommands(owner)
      if (compactionOwnedByExtension(bindGet(get, owner)().commands)) {
        get().showToast(COMPACTION_EXTENSION_MANAGED_MESSAGE, 'warning')
        return false
      }
      const payload: Record<string, unknown> = {}
      if (instructions?.trim()) payload.customInstructions = instructions.trim()
      // Pi may make multiple model calls while summarising a long session.
      // Its RPC client documents compaction as a command without a deadline.
      await tracedRpc(key, 'compact', payload, 0, 'compact')
      // Pi already emitted the compaction notice. get_messages now holds the
      // compacted model context, so reloading it would drop transcript history.
      await get().refreshState(threadKey(owner))
      // A retry that worked must not leave the previous failure on screen,
      // but it must not clear an unrelated error either. Clear `run.compaction`
      // on success as well in case Pi skipped `compaction_end`.
      bindSet(set, get, owner)((state) => ({
        ...(/^Context compaction (?:failed|timed out)/.test(state.error ?? '')
          ? { error: undefined }
          : {}),
        ...(state.run.compaction
          ? { run: { ...state.run, compaction: undefined } }
          : {})
      }))
      get().showToast('The conversation was summarised')
      return true
    } catch (error) {
      // Pi rejects a compact it cannot act on ("Nothing to compact",
      // "Already compacted") with the same error response as a provider
      // failure. Keep the real reason; only a genuine failure gets the
      // thread-level banner, a benign answer is a toast.
      const failure = describeCompactionFailure(messageOf(error))
      if (failure.benign) get().showToast(failure.message, 'warning')
      bindSet(set, get, owner)((state) => {
        // A benign answer (cancelled, nothing to compact) must also clear a
        // compaction failure left over from an earlier attempt — otherwise the
        // red banner stays above a run that has just said it is fine.
        const staleCompactionError = /^Context compaction (?:failed|timed out)/.test(state.error ?? '')
        return {
          error: failure.benign
            ? (staleCompactionError ? undefined : state.error)
            : failure.message,
          run: { ...state.run, compaction: undefined }
        }
      })
      return false
    } finally {
      compactionInFlight.delete(canonical)
      compactionInFlight.delete(threadKey(owner))
    }
  },

  async setAutoCompaction(enabled) {
    const owner = viewKeyOf(get())
    try {
      const key = await get().ensureRuntime(owner, 'set-auto-compaction')
      await tracedRpc(key, 'set_auto_compaction', { enabled }, undefined, 'set-auto-compaction')
      await get().refreshState(threadKey(owner))
    } catch (error) {
      const message = messageOf(error)
      bindSet(set, get, owner)({ error: message })
      get().showToast(message, 'error')
    }
  },

  async setAutoRetry(enabled) {
    const owner = viewKeyOf(get())
    try {
      const key = await get().ensureRuntime(owner, 'set-auto-retry')
      await tracedRpc(key, 'set_auto_retry', { enabled }, undefined, 'set-auto-retry')
      await get().refreshState(threadKey(owner))
    } catch (error) {
      const message = messageOf(error)
      bindSet(set, get, owner)({ error: message })
      get().showToast(message, 'error')
    }
  },

  async setSteeringMode(mode) {
    const owner = viewKeyOf(get())
    try {
      const key = await get().ensureRuntime(owner, 'set-steering')
      await tracedRpc(key, 'set_steering_mode', { mode }, undefined, 'set-steering')
      await get().refreshState(threadKey(owner))
    } catch (error) {
      bindSet(set, get, owner)({ error: messageOf(error) })
    }
  },

  async setFollowUpMode(mode) {
    const owner = viewKeyOf(get())
    try {
      const key = await get().ensureRuntime(owner, 'set-follow-up')
      await tracedRpc(key, 'set_follow_up_mode', { mode }, undefined, 'set-follow-up')
      await get().refreshState(threadKey(owner))
    } catch (error) {
      bindSet(set, get, owner)({ error: messageOf(error) })
    }
  },

  /**
   * Read Pi's `get_session_stats` for one conversation, on demand.
   *
   * The context panel used to read only the `stats` that `refreshState` left
   * behind, so a conversation that had never been through a refresh — a
   * reopened one, or one whose first read raced the process boot — showed an
   * empty panel with no way to ask again. This asks, and never starts a
   * process just to answer: a cold conversation keeps its transcript reading.
   */
  async readSessionStats(sessionKey = viewKeyOf(get())): Promise<SessionStats | undefined> {
    const key = threadKey(sessionKey)
    if (!key) return undefined
    if (typeof window.pi.runtime.has === 'function' && !(await window.pi.runtime.has(key))) {
      return undefined
    }
    try {
      // A live request breakdown is the newest reading there is; fetching the
      // whole transcript only to recompute an estimate would copy a large
      // payload over the wire for a row it would not replace.
      const existing = bindGet(get, key)().contextBreakdown
      const needsMessages = existing?.source !== 'request'
      const [stats, context] = await Promise.all([
        tracedRpc<SessionStats>(key, 'get_session_stats', undefined, 20_000, 'read-stats')
          .catch(() => undefined),
        needsMessages
          ? tracedRpc<{ messages?: AgentMessage[] }>(
              key,
              'get_messages',
              undefined,
              20_000,
              'read-context-breakdown'
            ).catch(() => undefined)
          : Promise.resolve(undefined)
      ])
      const patch: Partial<AppStore> = {}
      if (stats) patch.stats = stats
      if (context?.messages) {
        // A request can publish its breakdown while `get_messages` is in flight.
        const latest = bindGet(get, key)().contextBreakdown
        if (latest?.source !== 'request') {
          patch.contextBreakdown = estimateContextBreakdown(
            context.messages,
            stats?.contextUsage?.tokens
          )
        }
      }
      if (Object.keys(patch).length) bindSet(set, get, key)(patch)
      return stats
    } catch {
      // A process that stopped between the check and the read is not an error
      // the reader has to see; the panel falls back to the transcript.
      return undefined
    }
  },

  refreshLiveStats(sessionKey = viewKeyOf(get())) {
    const key = threadKey(sessionKey)
    if (!key) return
    if (liveStatsInFlight.has(key)) return
    const now = Date.now()
    const last = liveStatsAt.get(key) ?? 0
    if (now - last < LIVE_STATS_INTERVAL_MS) return
    setBoundedMap(liveStatsAt, key, now)
    const epoch = liveStatsEpoch.get(key) ?? 0
    const task = tracedRpc<SessionStats>(key, 'get_session_stats', undefined, 20_000, 'live-stats')
      .then((stats) => {
        if (!stats) return
        if (deletedSessionKeys.has(key)) return
        if ((liveStatsEpoch.get(key) ?? 0) !== epoch) return
        bindSet(set, get, key)({ stats })
      })
      .catch(() => {
        // A process that stopped between the event and the read is not an
        // error the reader has to see: the transcript still drives the line.
      })
      .finally(() => {
        liveStatsInFlight.delete(key)
      })
    liveStatsInFlight.set(key, task)
  },

  async refreshState(sessionKey = viewKeyOf(get()), options) {
    if (!sessionKey) return
    const key = threadKey(sessionKey)
    const request = ++refreshStateRequestSequence
    refreshStateRequests.set(key, request)
    const update = bindSet(set, get, key)
    const includeCatalog = options?.includeCatalog !== false
    try {
      const [state, models, levels, stats] = await Promise.all([
        tracedRpc<PiState>(key, 'get_state', undefined, undefined, 'refresh-state'),
        includeCatalog
          ? tracedRpc<{ models: ModelInfo[] }>(
              key,
              'get_available_models',
              undefined,
              undefined,
              'refresh-state'
            )
              .then((data) => data?.models ?? [])
              .catch(() => undefined as ModelInfo[] | undefined)
          : Promise.resolve(undefined as ModelInfo[] | undefined),
        includeCatalog
          ? tracedRpc<{ levels: string[] }>(
              key,
              'get_available_thinking_levels',
              undefined,
              undefined,
              'refresh-state'
            )
              .then((data) => data?.levels ?? [])
              .catch(() => undefined as string[] | undefined)
          : Promise.resolve(undefined as string[] | undefined),
        tracedRpc<SessionStats>(key, 'get_session_stats', undefined, undefined, 'refresh-state')
          .catch(() => undefined as SessionStats | undefined)
      ])
      if (!isCurrentStateRefresh(key, request)) return
      // A speculative start of a new chat announces the file it would write
      // but has not written it: promoting the draft now would move the
      // transcript and the unsent prompt onto a path no row can reopen, and
      // writing `piState`/`models`/`thinkingLevels` onto `state.sessionFile`
      // would strand them on a phantom key while the draft stays stale.
      const speculativeDraft = prewarmOnlyRuntimes.has(threadKey(key)) && threadKey(key).startsWith('draft:')
      const allowRekey = !speculativeDraft && options?.allowRekey !== false
      if (state?.sessionFile && allowRekey) {
        if (threadKey(key) !== state.sessionFile) {
          rekeyThread(set, get, key, state.sessionFile)
        }
        if (!isSideKeyInState(state.sessionFile, get()) && viewKeyOf(get()) === state.sessionFile) {
          void get().rememberSession(state.sessionFile)
        }
      }
      if (!isCurrentStateRefresh(key, request)) return
      // An empty or failed model list is not a reason to forget the provider.
      // Pi reports nothing while its registry is still loading, and replacing
      // the list with [] is what clears the picker.
      const owner = allowRekey && state?.sessionFile ? state.sessionFile : key
      const nextPiState =
        state && !allowRekey && state.sessionFile ? { ...state, sessionFile: undefined } : state
      const isSideOwner = isSideKeyInState(owner, get())
      const previousThread = bindGet(get, owner)()
      const nextModels = models && models.length > 0 ? models : previousThread.models
      // A failed read is not "this model has no levels". An empty list is.
      const nextLevels = levels ?? previousThread.thinkingLevels
      bindSet(set, get, owner)({
        piState: nextPiState,
        models: nextModels,
        thinkingLevels: nextLevels,
        stats
      })
      // A renderer that reloaded mid-run has no run in its store while Pi
      // (in the main process) is still working. Pi's own state is the truth:
      // the conversation says a run is going, with the start this window
      // remembers and no run id — the run's items are already in flight, and
      // a fabricated id or clock is what read a 20-minute turn as "Working
      // 12s" after every reload. A settled run with an outcome is a real
      // ending, never this case.
      if (state?.isStreaming === true) {
        const settled = bindGet(get, owner)().run
        if (settled.settled && settled.outcome === undefined && settled.durationMs === undefined) {
          const attachedBase: RunState = { phase: 'working', turns: 0, settled: false, attached: true }
          const attached = withRememberedRunStart(attachedBase, threadKey(owner))
          const attachedStart = attached.startedAt
          if (attachedStart !== undefined) rememberRunStart(threadKey(owner), attachedStart)
          bindSet(set, get, owner)({ isStreaming: true, run: attached })
        }
      }
      // Pi reports no model when its settings have no default and this launch
      // did not pass one. Put the saved/effective model back once the list can name it.
      const storeSnapshot = get()
      const saved = isSideOwner
        ? resolveEffectiveSessionModel(
            storeSnapshot,
            owner,
            nextModels.length > 0 ? nextModels : storeSnapshot.catalogModels
          )
        : resolveSavedModel(
            storeSnapshot.settings.model,
            storeSnapshot.settings.provider,
            nextModels.length > 0 ? nextModels : storeSnapshot.catalogModels
          )
      if (saved && !state?.model?.id && nextModels.some((model) => model.id === saved.id && model.provider === saved.provider)) {
        const attempt = `${owner}:${saved.provider}/${saved.id}`
        if (!modelRestoreAttempts.has(attempt)) {
          addBoundedSet(modelRestoreAttempts, attempt)
          void tracedRpc(
            owner,
            'set_model',
            { provider: saved.provider, modelId: saved.id },
            undefined,
            'restore-model'
          ).then(async () => {
            await get().refreshState(owner, options)
            const model = bindGet(get, owner)().piState?.model
            if (model?.provider === saved.provider && model.id === saved.id) {
              modelRestoreAttempts.delete(attempt)
            }
          }).catch(() => {
            modelRestoreAttempts.delete(attempt)
          })
        }
      }
      const savedLevel = isSideOwner
        ? resolveEffectiveThinkingLevel(storeSnapshot, owner)
        : storeSnapshot.settings.thinkingLevel
      if (savedLevel && !state?.thinkingLevel && nextLevels.includes(savedLevel)) {
        const attempt = `${owner}:thinking:${savedLevel}`
        if (!modelRestoreAttempts.has(attempt)) {
          addBoundedSet(modelRestoreAttempts, attempt)
          void tracedRpc(owner, 'set_thinking_level', { level: savedLevel }, undefined, 'restore-thinking')
            .then(async () => {
              await get().refreshState(owner, options)
              if (bindGet(get, owner)().piState?.thinkingLevel === savedLevel) {
                modelRestoreAttempts.delete(attempt)
              }
            })
            .catch(() => {
              modelRestoreAttempts.delete(attempt)
            })
        }
      }
    } catch (error) {
      if (isCurrentStateRefresh(key, request)) update({ error: messageOf(error) })
    } finally {
      const currentKey = threadKey(key)
      if (refreshStateRequests.get(currentKey) === request) refreshStateRequests.delete(currentKey)
    }
  },

  async refreshInfo() {
    try {
      const info = await window.pi.app.info()
      set({ info })
    } catch {
      /* ignore */
    }
  },

  /**
   * Remember which conversation was open in a project.
   * thread of the work they were in the middle of.
   */
  async rememberSession(file) {
    const epoch = workspaceEpoch
    const workspace = get().workspace
    if (!workspace || !file || isSideKeyInState(file, get())) return
    const last = get().settings.lastSessions ?? {}
    if (last[workspace.path] === file) return
    // The hint is written behind a short delay in the main process: a settings
    // write is a lock, a temporary file and a rename, and this is the only field
    // a conversation switch moves (see `SettingsStore.patchLastSession`).
    const remember = window.pi.settings.rememberSession
    const settings = typeof remember === 'function'
      ? await remember(workspace.path, file)
      : await window.pi.settings.patch(
          { lastSessions: { ...last, [workspace.path]: file } },
          { lastSessions: last }
        )
    if (epoch !== workspaceEpoch) return
    set({ settings })
  },

  async reloadMessages(sessionKey = viewKeyOf(get()), history) {
    const ownGet = bindGet(get, sessionKey)
    if (ownGet().isStreaming) return
    try {
      const data = await tracedRpc<{ messages: AgentMessage[] }>(
        threadKey(sessionKey),
        'get_messages',
        undefined,
        undefined,
        'reload-messages'
      ).catch((error: unknown) => {
        if (!history) throw error
        return undefined
      })
      if (ownGet().isStreaming) return
      const activeCanonical = viewKeyOf(get()) ? threadKey(viewKeyOf(get())) : ''
      const isViewed = !sessionKey || threadKey(sessionKey) === activeCanonical
      bindSet(set, get, sessionKey, { activeThreadHydrated: isViewed })({
        items: markTruncatedToolOutputs(
          itemsFromMessages(history?.messages ?? data?.messages ?? []),
          history?.toolOutputsTruncated
        ),
        ...(history || Array.isArray(data?.messages) ? { historyLoaded: true } : {}),
        ...(history ? { historyTruncated: history.historyTruncated } : {}),
        contextBreakdown: ownGet().contextBreakdown?.source === 'request'
          ? ownGet().contextBreakdown
          : data?.messages && estimateContextBreakdown(data.messages, ownGet().stats?.contextUsage?.tokens)
      })
      await get().refreshForkTargets(threadKey(sessionKey))
    } catch (error) {
      bindSet(set, get, sessionKey)({ error: messageOf(error) })
    }
  },

  async refreshCommands(sessionKey = viewKeyOf(get())) {
    const update = bindSet(set, get, sessionKey)
    try {
      const data = await tracedRpc<{ commands?: PiCommand[] }>(
        threadKey(sessionKey),
        'get_commands',
        undefined,
        undefined,
        'refresh-commands'
      )
      // The app's own commands come first — they are few, and they are the
      // ones the desktop app is for.
      const appNames = new Set(APP_COMMANDS.map((command) => command.name))
      update({
        commands: [
          ...APP_COMMANDS,
          ...(data?.commands ?? []).filter(
            (command) =>
              !appNames.has(command.name) &&
              command.name !== 'desktop-mode' &&
              command.name !== 'desktop-goal' &&
              command.name !== 'desktop-computer' &&
              command.name !== 'desktop-browser' &&
              command.name !== 'desktop-skills' &&
              command.name !== 'desktop-image' &&
              command.name !== 'desktop-rewind' &&
              command.name !== 'desktop-undo-rewind'
          )
        ]
      })
    } catch {
      update({ commands: APP_COMMANDS })
    }
  },

  async refreshSkillCommands(sessionKey = viewKeyOf(get())) {
    if (!sessionKey) return
    const key = threadKey(sessionKey)
    const current = bindGet(get, key)().commands
    if (current.some((command) => command.source === 'skill')) return
    const pending = skillCommandRequests.get(key)
    if (pending) {
      await pending.catch(() => undefined)
      return
    }

    const request = (async () => {
      const skills = await window.pi.runtime.listSkillCommands()
      const latest = bindGet(get, key)().commands
      const names = new Set(latest.map((command) => command.name))
      bindSet(set, get, key)({
        commands: [...latest, ...skills.filter((command) => !names.has(command.name))]
      })
    })()
    skillCommandRequests.set(key, request)
    try {
      await request
    } catch {
      // Skill discovery is optional until the first Pi conversation starts.
    } finally {
      if (skillCommandRequests.get(key) === request) skillCommandRequests.delete(key)
    }
  },

  /** Run one of the commands the app itself provides. */
  async runAppCommand(name: string) {
    switch (name) {
      case 'export':
        await get().exportSession()
        break
      case 'export-md':
        await get().exportSessionMarkdown()
        break
      case 'duplicate':
        await get().duplicateSession()
        break
      case 'branch': {
        const targets = get().forkTargets
        const last = targets[targets.length - 1]
        if (!last) {
          get().showToast('There is no prompt to branch from yet', 'warning')
          break
        }
        await get().forkFrom(last.entryId)
        break
      }
      // Pi's interactive names. `/fork` opens the picker (the session tree,
      // whose prompt rows carry the fork action); `/clone` duplicates.
      case 'fork':
        window.dispatchEvent(new CustomEvent('pi:open-session-tree'))
        break
      case 'clone':
        await get().duplicateSession()
        break
      case 'compact':
        await get().compact()
        break
      case 'copy': {
        const text = lastAssistantText(get().items)
        if (!text) {
          get().showToast('There is no answer to copy yet', 'warning')
          break
        }
        try {
          await navigator.clipboard.writeText(text)
          get().showToast('The last answer was copied')
        } catch {
          get().showToast('The clipboard is not available', 'error')
        }
        break
      }
      case 'changes':
      case 'files':
        // The inspector lives in the app shell, so it is asked for directly.
        window.dispatchEvent(
          new CustomEvent<InspectorRequest>('pi:open-inspector', { detail: { tab: name } })
        )
        break
      case 'commit':
        // Both the panel and the dialog belong to the shell: open the panel,
        // then bump the request the panel watches.
        window.dispatchEvent(
          new CustomEvent<InspectorRequest>('pi:open-inspector', {
            detail: { tab: 'changes' }
          })
        )
        get().requestCommit()
        break
      case 'terminal':
        window.dispatchEvent(new CustomEvent('pi:toggle-terminal'))
        break
      case 'tree':
        window.dispatchEvent(new CustomEvent('pi:open-session-tree'))
        break
      case 'mcp':
        window.dispatchEvent(new CustomEvent('pi:open-mcp'))
        break
      case 'new':
        await get().newChat()
        break
      case 'swarm':
        await get().setAgentMode(get().agentMode === 'swarm' ? 'default' : 'swarm')
        break
      case 'plugin':
        await get().setAgentMode(get().agentMode === 'plugin' ? 'default' : 'plugin')
        break
      case 'image':
        window.dispatchEvent(new CustomEvent('pi:enter-image-mode'))
        break
      case 'side':
        if (get().deskPage !== null) get().setDeskPage(null)
        dispatchOpenSideChat({ mode: 'open', focus: true })
        break
      default:
        break
    }
  },

  async updateSettings(patch, baseline) {
    if ('model' in patch || 'provider' in patch) {
      modelPreferenceSequence += 1
      const model = 'model' in patch ? patch.model : get().settings.model
      modelPreferenceValue = typeof model === 'string' ? model : null
    }
    if ('thinkingLevel' in patch) {
      thinkingPreferenceSequence += 1
      thinkingPreferenceValue = typeof patch.thinkingLevel === 'string' ? patch.thinkingLevel : null
    }
    const settings = await window.pi.settings.patch(patch, baseline)
    set({ settings })
    applyAppearance(settings, get().info?.forcedTheme)
    if (settings.promptPrediction !== true) get().clearPromptPrediction()
  },

  async saveProvider(input) {
    const selection = ++modelPreferenceSequence
    modelPreferenceValue = input.id && input.selectedModel
      ? `${input.id}/${input.selectedModel}`
      : null
    const key = viewKeyOf(get())
    const result = await window.pi.providers.save(input, key)
    if (modelPreferenceSequence === selection) {
      modelPreferenceValue = `${result.provider.id}/${input.selectedModel}`
      set({
        settings: {
          ...get().settings,
          provider: result.settings.provider,
          model: result.settings.model
        }
      })
    }
    await get().refreshModelCatalog()
    if (result.applied) await get().refreshState(threadKey(key))
    return result
  },

  async removeProvider(id) {
    const prefix = `${id}/`
    const selected = get().settings.provider === id ||
      get().settings.model?.startsWith(prefix) === true ||
      modelPreferenceValue?.startsWith(prefix) === true
    const selection = selected ? ++modelPreferenceSequence : modelPreferenceSequence
    if (selected) modelPreferenceValue = null
    const result = await window.pi.providers.remove(id)
    if (modelPreferenceSequence === selection) {
      modelPreferenceValue = typeof result.settings.model === 'string' ? result.settings.model : null
      set({
        settings: {
          ...get().settings,
          provider: result.settings.provider,
          model: result.settings.model
        }
      })
    }
    await get().refreshModelCatalog()
  },

  dismissError() {
    get().dismissSessionError()
  },

  showToast(message, level = 'info', sessionKey, openPath, openLabel) {
    const id = ++toastSequence
    const toast = {
      text: message,
      level,
      ...(sessionKey ? { sessionKey } : {}),
      ...(openPath ? { openPath } : {}),
      ...(openLabel ? { openLabel } : {})
    } as NonNullable<AppStore['toast']>
    // Keep the monotonic id non-enumerable so AppToast can key on `toast.id`
    // for replacement animations without altering the enumerable shape checked
    // by store tests (`deepEqual(toast, { text, level })`).
    Object.defineProperty(toast, 'id', { value: id, enumerable: false })
    set({ toast })
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = null
    if (!toastHeld) {
      toastTimer = setTimeout(() => {
        toastTimer = null
        set({ toast: undefined })
      }, 3200)
    }
  },

  clearToast() {
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = null
    toastHeld = false
    set({ toast: undefined })
  },

  holdToast() {
    toastHeld = true
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = null
  },

  releaseToast() {
    toastHeld = false
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = null
    if (!get().toast) return
    toastTimer = setTimeout(() => {
      toastTimer = null
      set({ toast: undefined })
    }, 3200)
  },

  async togglePin(file) {
    const wasPinned = await queueSessionSettings(async () => {
      const pinned = get().settings.pinnedSessions ?? []
      const wasPinned = pinned.includes(file)
      const next = wasPinned
        ? pinned.filter((entry) => entry !== file)
        : [...pinned, file]
      const settings = await window.pi.settings.patch({ pinnedSessions: next }, { pinnedSessions: pinned })
      set({ settings })
      return wasPinned
    })
    const language = get().settings.language ?? 'en'
    const name =
      get().sessions.find((session) => session.file === file)?.name ||
      translate('Conversation', language)
    const template = translate(
      wasPinned ? '{name} unpinned' : '{name} pinned to the top',
      language
    )
    get().showToast(template.replace('{name}', () => name))
  },

  async respondUi(response, target) {
    const state = get()
    const viewKey = viewKeyOf(state)
    const explicitKey = target?.sessionKey ? threadKey(target.sessionKey.trim()) : undefined
    const lookupKey = explicitKey || (viewKey ? threadKey(viewKey) : '')
    const thread = lookupKey ? state.threads[lookupKey] : undefined
    const queue = pendingDialogsFor(thread, explicitKey ? undefined : state.uiRequest)
    let request = target?.requestId
      ? queue.find((entry) => entry.id === target.requestId)
      : queue[0]
    let resolvedKey = lookupKey
    if (!request && target?.requestId) {
      for (const [candidateKey, candidateThread] of Object.entries(state.threads)) {
        const found = pendingDialogsFor(candidateThread).find((entry) => entry.id === target.requestId)
        if (found) {
          request = found
          resolvedKey = threadKey(candidateKey)
          break
        }
      }
    }
    if (!request) return
    const routeKey = threadKey(request.sessionKey || resolvedKey || '')
    if (respondingUiIds.has(request.id)) return
    respondingUiIds.add(request.id)
    try {
      // Send over RPC before popping so a failed IPC leaves the dialog intact
      // for retry rather than silently leaving Pi waiting forever.
      await window.pi.runtime.respondUi(request.id, response, routeKey || request.ownerId)
      clearExtensionUiMeta([request.id])
      const ownerKey = threadKey(routeKey || viewKeyOf(get()))
      if (ownerKey) {
        bindSet(set, get, ownerKey)((current) => {
          const canonicalOwner = threadKey(ownerKey)
          const remaining = pendingDialogsFor(get().threads[canonicalOwner], current.uiRequest).filter(
            (entry) => entry.id !== request!.id
          )
          return {
            uiRequests: remaining,
            uiRequest: remaining[0],
            run:
              current.run.phase === 'waiting_approval'
                ? { ...current.run, phase: phaseAfterDialog(current, remaining.length) }
                : current.run
          }
        })
      } else {
        set((current) => {
          const remaining = (current.uiRequests ?? []).filter((entry) => entry.id !== request!.id)
          return {
            uiRequests: remaining,
            uiRequest: remaining[0],
            run:
              current.run.phase === 'waiting_approval'
                ? { ...current.run, phase: phaseAfterDialog(current, remaining.length) }
                : current.run
          }
        })
      }
    } catch (error) {
      const message = messageOf(error) || 'Could not send your response'
      set({ error: message })
      get().showToast(message, 'error')
    } finally {
      respondingUiIds.delete(request.id)
    }
  },

  async dismissUi(target) {
    await get().respondUi({ cancelled: true }, target)
  },

  clearComposerText(sessionKey) {
    const rawTarget = (sessionKey ?? viewKeyOf(get())).trim()
    const targetKey = rawTarget ? threadKey(rawTarget) : ''
    const currentView = viewKeyOf(get())
    const currentCanonical = currentView ? threadKey(currentView) : ''
    const isViewed = !targetKey || targetKey === currentCanonical
    set((state) => {
      const hasEntry = Boolean(targetKey && targetKey in state.composerTexts)
      if (!hasEntry && (!isViewed || state.composerText === undefined)) return state
      const nextComposerTexts = hasEntry ? { ...state.composerTexts } : state.composerTexts
      if (hasEntry) delete nextComposerTexts[targetKey]
      return {
        ...(hasEntry ? { composerTexts: nextComposerTexts } : {}),
        ...(isViewed ? { composerText: undefined } : {})
      }
    })
  },

  insertIntoComposer(text, mode = 'append', sessionKey) {
    const trimmed = text.trim()
    if (!trimmed) return
    // A trailing space is kept when there is one, so the user can go on
    // typing right after the text that was put in.
    const addition = text.endsWith(' ') ? `${trimmed} ` : trimmed
    const rawTarget = (sessionKey ?? viewKeyOf(get())).trim()
    const targetKey = rawTarget ? threadKey(rawTarget) : ''
    const currentView = viewKeyOf(get())
    const currentCanonical = currentView ? threadKey(currentView) : ''
    const isViewed = !targetKey || targetKey === currentCanonical
    set((state) => {
      const nextDrafts = { ...state.drafts }
      if (targetKey) {
        const previous = nextDrafts[targetKey] ?? { text: '', images: [] }
        const mergedText =
          mode === 'replace' || !previous.text.trim()
            ? addition
            : `${previous.text.trimEnd()}\n${addition}`
        nextDrafts[targetKey] = {
          ...previous,
          text: mergedText
        }
      }
      persistDraftSnapshot(state, nextDrafts, undefined, { debounce: true })
      const nextSeq =
        Math.max(
          state.composerInsert?.seq ?? 0,
          targetKey ? (state.composerInserts[targetKey]?.seq ?? 0) : 0
        ) + 1
      const insertEntry = { text: addition, seq: nextSeq, mode }
      return {
        drafts: nextDrafts,
        ...(targetKey
          ? {
              composerInserts: {
                ...state.composerInserts,
                [targetKey]: insertEntry
              }
            }
          : {}),
        ...(isViewed ? { composerInsert: insertEntry } : {})
      }
    })
  },

  attachComposerUse(use, sessionKey) {
    const rawTarget = (sessionKey ?? viewKeyOf(get())).trim()
    const targetKey = rawTarget ? threadKey(rawTarget) : ''
    if (!targetKey) return
    // One chip leads the box: a use reference takes the place a slash command
    // would hold there, and using an entry is a chat prompt, not an image
    // prompt. The reader's own text is left untouched. `updateDraft` is the
    // writer so the promoted-draft mirror and the snapshot see it too.
    get().updateDraft(targetKey, (previous) => ({
      ...previous,
      command: undefined,
      image: undefined,
      use
    }))
  },

  async duplicateSession() {
    await cloneConversation(set, get, 'copy')
  },

  async refreshForkTargets(sessionKey = viewKeyOf(get())) {
    const update = bindSet(set, get, sessionKey)
    try {
      const data = await tracedRpc<{ messages?: ForkTarget[] }>(
        threadKey(sessionKey),
        'get_fork_messages',
        undefined,
        undefined,
        'refresh-fork-targets'
      )
      update({ forkTargets: data?.messages ?? [] })
    } catch {
      update({ forkTargets: [] })
    }
  },

  async forkFrom(entryId, options) {
    if (get().forking || get().duplicating) return false
    const run = get().run
    if (get().isStreaming || run.phase !== 'idle' || Boolean(run.compaction)) {
      get().showToast('Wait for the current turn to finish before branching', 'warning')
      return false
    }
    const owner = viewKeyOf(get())
    const originSession = get().sessions.find((session) => session.file === owner)
    const origin = originSession?.name || originSession?.preview || ''
    set({ forking: true })
    try {
      const source = await get().ensureRuntime(owner, 'session-fork')
      sessionMutationSeq += 1
      const result = await tracedRpc<{ text?: string; cancelled?: boolean; sessionFile?: string }>(
        source,
        'fork',
        { entryId },
        undefined,
        'session-fork'
      )
      if (result?.cancelled) {
        get().showToast('The branch was cancelled', 'warning')
        return false
      }
      // The fork opens a new session file, so everything that points at the
      // old one has to be refreshed.
      const key = result?.sessionFile ?? threadKey(owner)
      await get().refreshState(key)
      await get().hydrateSession(key, 'branch')
      await get().refreshForkTargets(key)
      await get().refreshSessions()
      // Two conversations that start with the same prompt are hard to tell
      // apart in the sidebar, so the branch gets a name of its own.
      const label = (origin || result?.text || 'Conversation').trim()
      const short = label.length > 44 ? `${label.slice(0, 43)}…` : label
      await tracedRpc(
        key,
        'set_session_name',
        { name: `${short} · branch` },
        undefined,
        'session-fork'
      )
      await get().refreshSessions()
      // Pi forks *before* the message, so the prompt comes back as text for
      // the user to tweak and send again. A fork from the transcript also has
      // the pictures that travelled with it, so the prompt can be sent again
      // whole. A fork from an answer keeps the box empty.
      if (options?.keepPrompt !== false) {
        const prompt = result?.text?.trim()
        if (options?.images?.length) {
          const previous = get().drafts[key] ?? { text: '', images: [] }
          get().updateDraft(key, {
            ...previous,
            images: options.images.map((image, index) => ({
              type: 'image' as const,
              data: image.data,
              mimeType: image.mimeType,
              id: `forked-${Date.now().toString(36)}-${index}`,
              name: `image-${index + 1}`,
              bytes: Math.ceil((image.data.length * 3) / 4)
            }))
          })
        }
        if (prompt) get().insertIntoComposer(prompt, 'replace', key)
      }
      get().showToast('Branched into a new conversation')
      return true
    } catch (error) {
      bindSet(set, get, owner)({ error: messageOf(error) })
      return false
    } finally {
      set({ forking: false })
    }
  },

  /**
   * Fork from a prompt the reader picked in the transcript.
   *
   * A live prompt carries no persisted entry id until the branch is read
   * back, so the id is resolved the same way the in-place editor resolves it.
   * The prompt's pictures travel with it: the fork lands *before* the message,
   * so they are not in the new branch unless they come back in the box.
   */
  async forkFromMessage(item) {
    if (item.pending) {
      get().showToast('Wait for the current turn to finish before branching', 'warning')
      return false
    }
    const run = get().run
    if (get().isStreaming || run.phase !== 'idle' || Boolean(run.compaction)) {
      get().showToast('Wait for the current turn to finish before branching', 'warning')
      return false
    }
    const owner = viewKeyOf(get())
    if (!owner) return false
    const entryId = await resolveUserEntryId(owner, item)
    // Resolving a live prompt reads the branch; a navigation during that read
    // owns the screen now, and the fork must not land in that conversation.
    if (threadKey(viewKeyOf(get())) !== threadKey(owner)) return false
    if (!entryId) {
      get().showToast('This message cannot be forked', 'warning')
      return false
    }
    return get().forkFrom(entryId, { images: item.images })
  },

  /**
   * Branch after a turn's answer.
   *
   * Pi forks *before* a user message, so the next prompt is the anchor: the
   * new branch keeps everything through the answer and drops the prompt the
   * reader is branching away from. On the last turn there is no next prompt —
   * the whole conversation is cloned instead. Either way the box starts empty.
   */
  async forkAfterAnswer(nextPrompt) {
    const run = get().run
    if (get().isStreaming || run.phase !== 'idle' || Boolean(run.compaction)) {
      get().showToast('Wait for the current turn to finish before branching', 'warning')
      return false
    }
    if (!nextPrompt) return cloneConversation(set, get, 'branch')
    if (nextPrompt.pending) {
      get().showToast('Wait for the current turn to finish before branching', 'warning')
      return false
    }
    const owner = viewKeyOf(get())
    if (!owner) return false
    const entryId = await resolveUserEntryId(owner, nextPrompt)
    if (threadKey(viewKeyOf(get())) !== threadKey(owner)) return false
    if (!entryId) {
      get().showToast('This message cannot be forked', 'warning')
      return false
    }
    return get().forkFrom(entryId, { keepPrompt: false })
  },

  /**
   * Fork a conversation named in the sidebar at its latest state.
   *
   * This is a clone of the whole transcript at the current leaf, not a rewind
   * to the last prompt: the reader asked to continue from where the
   * conversation stands. The row may not be the one on screen, so selecting it
   * first is what gives the branch a view to land in.
   */
  async forkSessionFrom(session) {
    const target = threadKey(session.file)
    if (threadKey(viewKeyOf(get())) !== target) {
      await get().selectSession(session, 'sidebar-fork')
    }
    // A slower navigation owns the screen now; do not fork the wrong chat.
    if (threadKey(viewKeyOf(get())) !== target) return false
    return cloneConversation(set, get, 'branch')
  },

  /** Duplicate a conversation named in the sidebar, switching to the copy. */
  async duplicateSessionFrom(session) {
    const target = threadKey(session.file)
    if (threadKey(viewKeyOf(get())) !== target) {
      await get().selectSession(session, 'sidebar-duplicate')
    }
    if (threadKey(viewKeyOf(get())) !== target) return
    await get().duplicateSession()
  },

  async editMessageFrom(target, text, images = []) {
    await applyMessageEdit(set, get, 'recall', target, text, images)
  },

  /**
   * Send an edited prompt on the session it belongs to.
   *
   * This is the transcript's in-place editor's Send: the session tree rewinds
   * to before the prompt, the messages after it go away, and the edited text is
   * sent on that same session — one action, which is what "edit and send"
   * means. Answers false when the edit was refused or the send failed (the text
   * is then left in the composer rather than dropped).
   */
  async submitMessageEdit(target, text) {
    return applyMessageEdit(set, get, 'send', target, text, [])
  },

  async undoRewind() {
    const state = get()
    const owner = viewKeyOf(state)
    if (!owner || !state.rewindUndo || state.forking) return
    if (state.isStreaming || state.run.phase !== 'idle' || state.run.compaction) {
      get().showToast('Wait for the current turn to finish before undoing the edit', 'warning')
      return
    }
    set({ forking: true })
    try {
      const key = threadKey(owner)
      await get().ensureRuntime(owner, 'message-undo')
      // A Pi process keeps the extension set it started with; a build that
      // added the undo command after this process booted has to restart it,
      // or the command would be sent to the model as a chat prompt.
      const commandList = await tracedRpc<{ commands?: PiCommand[] }>(
        key,
        'get_commands',
        undefined,
        undefined,
        'message-undo'
      )
      if (
        !(commandList?.commands ?? []).some((command) => command.name === 'desktop-undo-rewind') &&
        typeof window.pi.runtime.stop === 'function'
      ) {
        await window.pi.runtime.stop(key)
        await get().ensureRuntime(owner, 'message-undo-reload')
      }
      const undoWatch: typeof pendingUndoRewind = { sessionKey: key }
      pendingUndoRewind = undoWatch
      const result = await tracedRpc<{ cancelled?: boolean; disposition?: string }>(
        key, 'prompt', { message: '/desktop-undo-rewind' }, 60_000, 'message-undo'
      )
      if (undoWatch.error) throw new Error(undoWatch.error)
      if (result?.cancelled) {
        get().showToast('Undo was cancelled', 'warning')
        return
      }
      if (result?.disposition !== 'handled') throw new Error('The edit cannot be undone')
      await get().refreshState(key)
      // The restored branch is the saved one, not the runtime's compacted
      // context: replay all of it so the messages the edit hid come back.
      const history = await window.pi.sessions.hydrate(owner, 'branch').catch(() => undefined)
      await get().reloadMessages(key, history
        ? {
            messages: history.messages,
            historyTruncated: history.historyTruncated,
            toolOutputsTruncated: history.toolOutputsTruncated
          }
        : undefined)
      bindSet(set, get, key)({ rewindUndo: undefined })
      get().showToast('The messages the edit had removed are back')
    } catch (error) {
      const message = messageOf(error)
      bindSet(set, get, owner)({ error: message })
      get().showToast(message, 'error')
    } finally {
      pendingUndoRewind = undefined
      set({ forking: false })
    }
  },

  async refreshGit(options: { counts?: boolean; maxAgeMs?: number } = {}) {
    // Git describes the open folder, not the conversation on screen.
    const counts = options.counts !== false
    const epoch = projectEpoch
    const mutation = gitMutationSeq
    const existing = gitRefreshInFlight
    if (existing && existing.epoch === epoch && existing.mutation === mutation) {
      if (existing.counts || !counts) return existing.promise
      // A background `counts: false` read is already running for this tree;
      // await it and upgrade via `ensureGitLineCounts` instead of discarding it
      // and spawning a second `git status` process.
      return existing.promise.then(() => {
        if (epoch !== projectEpoch || mutation !== gitMutationSeq) return
        if (get().git?.countsPending) return get().ensureGitLineCounts()
      })
    }
    if (
      options.maxAgeMs !== undefined &&
      get().git &&
      Date.now() - get().gitReadAt < options.maxAgeMs
    ) {
      if (counts && get().git?.countsPending) return get().ensureGitLineCounts()
      return
    }
    const request = ++gitStatusRequest
    gitLineCountsRequest += 1
    const promise = (async () => {
      try {
        const git = await window.pi.git.status(get().workspace?.path ?? '', { counts })
        if (epoch !== projectEpoch || request !== gitStatusRequest) return
        set({ git, gitReadAt: Date.now() })
      } catch {
        if (epoch !== projectEpoch || request !== gitStatusRequest) return
        // A folder that is not a repository is a normal state, not an error.
        set({ git: undefined, gitReadAt: Date.now() })
      }
    })().finally(() => {
      if (gitRefreshInFlight?.promise === promise) gitRefreshInFlight = null
    })
    gitRefreshInFlight = { epoch, mutation, counts, promise }
    return promise
  },

  async refreshPullRequest(options: { maxAgeMs?: number } = {}) {
    const state = get()
    const workspacePath = state.workspace?.path ?? ''
    const branch = state.git?.branch ?? ''
    const key = pullRequestKeyOf(workspacePath, branch)
    if (!workspacePath || !state.git?.isRepo) {
      if (state.pullRequest || state.pullRequestReadAt !== 0 || state.pullRequestKey !== undefined) {
        set({ pullRequest: undefined, pullRequestReadAt: 0, pullRequestKey: undefined })
      }
      return
    }
    // A reading belongs to one branch. Dropping the previous branch's chip
    // before the probe answers is what keeps a merged pull request of `main`
    // from sitting beside `feature`'s chip for a frame.
    if (state.pullRequestKey !== undefined && state.pullRequestKey !== key) {
      set({ pullRequest: undefined, pullRequestReadAt: 0, pullRequestKey: undefined })
    }
    const maxAgeMs = options.maxAgeMs ?? 0
    if (state.pullRequestKey === key && Date.now() - state.pullRequestReadAt < maxAgeMs) return
    const epoch = projectEpoch
    const existing = pullRequestInFlight
    if (existing && existing.epoch === epoch && existing.key === key) {
      // A forced caller that has no reading for this branch yet is asking for
      // the first answer, and the probe in flight *is* that answer: joining it
      // is right, because neither side can be looking at an older reading. This
      // is the launch — a mount and the window's own focus both force a read
      // before anything has answered, and a follow-up there bought a second
      // `gh` process (1.8 s on a signed-out machine) for the same question.
      if (state.pullRequestKey !== key) return existing.promise
      // A forced read (a settled run, a focus) may be asking because the PR was
      // created after that probe started. Answer it, then ask again on a fresh
      // probe rather than handing back a reading from before the event. One
      // follow-up is shared: two forced callers during the same probe are one
      // question, not two `gh` processes.
      if (maxAgeMs > 0) return existing.promise
      if (!existing.followUp) {
        existing.followUp = existing.promise.then(() => get().refreshPullRequest({ maxAgeMs: 0 }))
      }
      return existing.followUp
    }
    const request = ++pullRequestRequest
    const promise = (async () => {
      try {
        const pullRequest = await window.pi.git.pullRequest(workspacePath, branch)
        if (epoch !== projectEpoch || request !== pullRequestRequest) return
        // A timeout, DNS failure or rate limit says nothing about the branch:
        // a probe that could not answer keeps the pull request it already
        // found, the way the update checker keeps its last good reading. The
        // durable reasons (no CLI, signed out, not GitHub) do replace it.
        const current = get()
        const kept =
          pullRequest.status === 'unavailable' &&
          pullRequest.reason === 'error' &&
          current.pullRequestKey === key &&
          current.pullRequest?.status === 'found'
            ? current.pullRequest
            : undefined
        set({ pullRequest: kept ?? pullRequest, pullRequestReadAt: Date.now(), pullRequestKey: key })
      } catch {
        if (epoch !== projectEpoch || request !== pullRequestRequest) return
        // An IPC rejection is the same transient failure an unavailable
        // 'error' reading describes: keep a found pull request on screen.
        const current = get()
        const kept =
          current.pullRequestKey === key && current.pullRequest?.status === 'found'
            ? current.pullRequest
            : undefined
        set({ pullRequest: kept, pullRequestReadAt: Date.now(), pullRequestKey: key })
      }
    })().finally(() => {
      if (pullRequestInFlight?.promise === promise) pullRequestInFlight = null
    })
    pullRequestInFlight = { epoch, key, promise }
    return promise
  },

  /**
   * Ask GitHub which pull request each conversation folder is working on.
   *
   * The sidebar names the folders of its mounted rows; a folder that already
   * has a reading inside the freshness window is skipped, and a folder asked
   * about while a read for it is in flight joins that read rather than starting
   * a second probe. Twelve rows of one project are one `gh pr view`.
   */
  async refreshSessionPullRequests(cwds: string[], options: { maxAgeMs?: number } = {}) {
    const bridge = window.pi?.git
    if (!bridge?.sessionPullRequests) return
    const maxAgeMs = options.maxAgeMs ?? SESSION_PULL_REQUESTS_FRESH_MS
    const asked: string[] = []
    const seen = new Set<string>()
    const known = get().sessionPullRequests
    const readAt = get().sessionPullRequestsReadAt
    const now = Date.now()
    for (const raw of cwds) {
      if (typeof raw !== 'string') continue
      const cwd = raw.trim()
      if (!cwd) continue
      const key = sessionPullRequestKey(cwd)
      if (seen.has(key)) continue
      seen.add(key)
      // A fresh reading for the same folder answers this call; a forced read
      // (a settled turn that may have run `gh pr create`) is what `maxAgeMs: 0`
      // asks for, and it re-probes even when the reading is young.
      if (maxAgeMs > 0 && known[key] && now - readAt < maxAgeMs) continue
      asked.push(cwd)
    }
    if (asked.length === 0) return
    const inFlight = sessionPullRequestsInFlight
    if (inFlight) {
      let joined = false
      for (const cwd of asked) {
        if (inFlight.asked.has(cwd)) continue
        inFlight.asked.add(cwd)
        joined = true
      }
      if (!joined) return inFlight.promise
      // A row that mounted while the batch was in flight asked for a folder
      // that probe does not cover. The folders it does not cover get one
      // follow-up probe, shared by every caller that joined meanwhile — the
      // same rule the single-folder read follows. Without it those rows kept
      // no mark until something forced a fresh read.
      if (!inFlight.followUp) {
        inFlight.followUp = inFlight.promise.then(async () => {
          const pending = [...inFlight.asked].filter((cwd) => !inFlight.answered.has(cwd))
          for (const cwd of pending) inFlight.answered.add(cwd)
          if (pending.length > 0) {
            await get().refreshSessionPullRequests(pending, { maxAgeMs: 0 })
          }
        })
      }
      return inFlight.followUp
    }
    const request = ++sessionPullRequestsRequest
    const promise = (async () => {
      try {
        const readings = await bridge.sessionPullRequests(asked)
        if (request !== sessionPullRequestsRequest) return
        set((state) => {
          const next = { ...state.sessionPullRequests }
          for (const reading of readings) {
            if (!reading?.cwd) continue
            next[sessionPullRequestKey(reading.cwd)] = reading
          }
          return { sessionPullRequests: next, sessionPullRequestsReadAt: Date.now() }
        })
      } catch {
        // A bridge that failed is not news: the rows simply keep their marks.
      }
    })().finally(() => {
      if (sessionPullRequestsInFlight?.promise === promise) sessionPullRequestsInFlight = null
    })
    sessionPullRequestsInFlight = {
      promise,
      asked: new Set(asked),
      answered: new Set(asked)
    }
    return promise
  },

  /**
   * Ask GitHub about pull request pages a conversation created.
   *
   * A created pull request can live in another repository than the
   * conversation's folder (the run `cd`s into a sibling checkout, or names it
   * with `--repo`), so the page the create printed is what the row reads. A
   * page read inside `SESSION_PULL_REQUESTS_FRESH_MS` is not asked again.
   */
  async refreshCreatedPullRequests(urls, options = {}) {
    const bridge = window.pi?.git
    if (!bridge?.pullRequestsByUrl) return
    const maxAgeMs = options.maxAgeMs ?? SESSION_PULL_REQUESTS_FRESH_MS
    const known = get().createdPullRequestReadings
    const now = Date.now()
    const asked: string[] = []
    const seen = new Set<string>()
    for (const raw of urls) {
      if (typeof raw !== 'string') continue
      const url = raw.trim()
      if (!url || seen.has(url) || createdPullRequestReads.has(url)) continue
      seen.add(url)
      // Each page answers for itself: the freshness of one reading must not
      // make another page's older reading look new.
      const reading = known[url]
      // A transient failure is not a fact to keep for the freshness window; a
      // later hover asks again (the main-process hold makes that retry cheap
      // until its own short window expires).
      const transient = reading?.status === 'unavailable' && reading.reason === 'error'
      if (maxAgeMs > 0 && reading && now - reading.readAt < maxAgeMs && !transient) continue
      asked.push(url)
    }
    if (asked.length === 0) return
    for (const url of asked) createdPullRequestReads.add(url)
    try {
      // Ask in small groups and publish each as soon as it answers, so a long
      // list fills from the newest page down instead of waiting for every page
      // before the hover card shows more than its first row.
      for (let start = 0; start < asked.length; start += CREATED_PULL_REQUEST_READ_BATCH) {
        const batch = asked.slice(start, start + CREATED_PULL_REQUEST_READ_BATCH)
        try {
          const readings = await bridge.pullRequestsByUrl(batch)
          set((state) => {
            const next = { ...state.createdPullRequestReadings }
            for (const entry of readings) {
              if (!entry?.url) continue
              const prior = next[entry.url]
              // A transient probe failure (a timeout, a rate limit, the network)
              // must not erase a found reading; only a durable answer may replace
              // it, the same rule the folder's read keeps.
              if (
                prior?.status === 'found' &&
                entry.reading.status === 'unavailable' &&
                entry.reading.reason === 'error'
              ) continue
              next[entry.url] = entry.reading
            }
            return { createdPullRequestReadings: next }
          })
        } catch {
          // One failed group is not news: the next group may still answer and
          // the rows that were not read keep their fallback mark.
        }
      }
    } finally {
      for (const url of asked) createdPullRequestReads.delete(url)
    }
  },

  /**
   * Fill the ± line counts a background status read skipped.
   *
   * The counts are a second git process, and only the surfaces that show them
   * need it: the Changes and Review panels, the task rail's diff badge and the
   * commit dialog ask for them when they mount, and a background refresh after
   * a tool call does not. Reading them once per status is what keeps the
   * per-edit refresh to a single process.
   */
  async ensureGitLineCounts() {
    const git = get().git
    if (!git?.isRepo || git.countsPending !== true) return
    // A status read already on its way answers this: a panel that opens asks for
    // the counts as part of that read (`refreshGit()` defaults to them), and
    // asking here as well bought a second process for the same tree.
    if (gitRefreshInFlight) return
    const epoch = projectEpoch
    const mutation = gitMutationSeq
    if (
      gitLineCountsInFlight &&
      gitLineCountsInFlight.epoch === epoch &&
      gitLineCountsInFlight.mutation === mutation
    ) {
      return gitLineCountsInFlight.promise
    }
    const request = ++gitLineCountsRequest
    const promise = (async () => {
      try {
        const counts = await window.pi.git.lineCounts(get().workspace?.path ?? '')
        if (epoch !== projectEpoch || request !== gitLineCountsRequest) return
        const current = get().git
        if (!current?.countsPending) return
        set({
          git: {
            ...current,
            countsPending: false,
            files: current.files.map((file) => {
              const known = counts[file.path]
              return known ? { ...file, added: known.added, removed: known.removed } : file
            })
          }
        })
      } catch {
        // The counts are an enhancement: a failure leaves the list without them.
      }
    })().finally(() => {
      if (gitLineCountsInFlight?.promise === promise) gitLineCountsInFlight = null
    })
    gitLineCountsInFlight = { epoch, mutation, promise }
    return promise
  },

  scheduleGitRefresh(delayMs = GIT_REFRESH_DEBOUNCE_MS) {
    // A run that touches a dozen files would otherwise ask git for the whole
    // working tree a dozen times. One trailing read is enough: the list on
    // screen has to catch up *during* the run, not once per edit.
    if (gitRefreshTimer !== null) return
    gitRefreshTimer = window.setTimeout(() => {
      gitRefreshTimer = null
      gitMutationSeq += 1
      void get().refreshGit({ counts: false })
    }, delayMs)
  },

  async commitChanges(message, includeUnstaged, expectedRoot) {
    const result = await window.pi.git.commit(message, includeUnstaged, expectedRoot)
    if (result.ok) {
      gitMutationSeq += 1
      get().showToast(result.hash ? `Committed ${result.hash}` : 'Changes committed')
      // The dialog closes on the commit itself; the branch chip and the
      // review panel catch up in the background rather than holding it open.
      void get().refreshGit()
    }
    // A failed commit is reported by the dialog inline, which keeps the
    // message and the file list in front of the reader.
    return result
  },

  async stageFile(file, expectedRoot) {
    const result = await window.pi.git.stageFile(file, expectedRoot)
    if (!result.ok) {
      get().showToast(result.error ?? 'The file could not be staged', 'error')
      return result
    }
    gitMutationSeq += 1
    await get().refreshGit()
    return result
  },

  async unstageFile(file, expectedRoot) {
    const result = await window.pi.git.unstageFile(file, expectedRoot)
    if (!result.ok) {
      get().showToast(result.error ?? 'The file could not be unstaged', 'error')
      return result
    }
    gitMutationSeq += 1
    await get().refreshGit()
    return result
  },

  async stageAll(expectedRoot) {
    const result = await window.pi.git.stageAll(expectedRoot)
    if (!result.ok) {
      get().showToast(result.error ?? 'The files could not be staged', 'error')
      return result
    }
    gitMutationSeq += 1
    await get().refreshGit()
    return result
  },

  async unstageAll(expectedRoot) {
    const result = await window.pi.git.unstageAll(expectedRoot)
    if (!result.ok) {
      get().showToast(result.error ?? 'The files could not be unstaged', 'error')
      return result
    }
    gitMutationSeq += 1
    await get().refreshGit()
    return result
  },

  async pushGit(expectedRoot) {
    const result = await window.pi.git.push(expectedRoot)
    if (!result.ok) {
      get().showToast(result.error ?? 'Could not push branch', 'error')
      return result
    }
    gitMutationSeq += 1
    await get().refreshGit()
    get().showToast('Pushed to remote')
    return result
  },

  async pullGit(expectedRoot) {
    const result = await window.pi.git.pull(expectedRoot)
    if (!result.ok) {
      get().showToast(result.error ?? 'Could not pull branch', 'error')
      return result
    }
    gitMutationSeq += 1
    await get().refreshGit()
    get().showToast('Pulled latest changes')
    return result
  },

  requestCommit() {
    // A request, not a counter: the panel consumes it when it opens the dialog,
    // so remounting the panel later cannot pop the dialog a second time.
    set((state) => (state.commitRequest === 1 ? {} : { commitRequest: 1 }))
  },

  consumeCommitRequest() {
    set((state) => (state.commitRequest === 0 ? {} : { commitRequest: 0 }))
  },

  async openSearchHit(hit, query) {
    const known = get().sessions.find((entry) => entry.file === hit.file)
    const session: SessionMeta = known
      ? { ...known, messageCount: Math.max(1, known.messageCount) }
      : {
          id: hit.sessionId,
          file: hit.file,
          cwd: hit.cwd,
          name: hit.name,
          preview: hit.preview,
          updatedAt: hit.updatedAt,
          // A search hit proves this on-disk session has at least one message.
          // Keep that fact so selectSession hydrates the transcript and can land
          // the pending jump in the message that matched.
          messageCount: 1
        }
    try {
      // Another project's conversation is opened first; the thread of that
      // project is the one the jump belongs to. A run in the current one is
      // never ended for a search hit — the reader asked to look, not to stop.
      if (get().activeSessionFile !== hit.file) {
        await get().selectSession(session, 'search-open')
      }
      if (get().activeSessionFile !== hit.file) return
      set((state) => ({
        pendingJump: {
          file: hit.file,
          role: hit.role,
          snippet: hit.snippet,
          query,
          seq: (state.pendingJump?.seq ?? 0) + 1
        }
      }))
    } catch (error) {
      set({ error: messageOf(error) })
    }
  },

  consumeJump() {
    set({ pendingJump: undefined })
  }
} })

const rawStoreSetState = useAppStore.setState.bind(useAppStore)
useAppStore.setState = ((partial, replace) => {
  if (replace) {
    rawStoreSetState(partial as AppStore, true)
    return
  }
  rawStoreSetState((state) => {
    const patch = typeof partial === 'function' ? partial(state) : partial
    if (!patch || patch === state) return patch
    return withRevisions(state, patch)
  })
}) as typeof useAppStore.setState

// Development aid: the screenshot harness drives the store to reach states
// that are hard to produce on purpose, such as a retry in progress.
if (typeof window !== 'undefined' && (window as { __piDesktopDev?: unknown }).__piDesktopDev) {
  ;(window as unknown as { __piDesktopStore?: typeof useAppStore }).__piDesktopStore = useAppStore
}

/**
 * Keep the tray's right-click menu in sync with the conversations on screen.
 * Only the fields the menu shows are signed, so the burst of text/thinking
 * deltas during a stream does not rebuild the native menu on every frame.
 */
let lastTraySessions: readonly SessionMeta[] | undefined
let lastTrayMetaVersion = -1
let lastTrayWorkspace: string | undefined
function pushTrayConversations(state: AppStore): void {
  // `threadsMetaVersion` bumps on isStreaming / name / first-prompt changes but
  // not on text deltas, so the menu is rebuilt only when its content can differ.
  if (
    state.sessions === lastTraySessions &&
    state.threadsMetaVersion === lastTrayMetaVersion &&
    state.workspace?.path === lastTrayWorkspace
  ) return
  lastTraySessions = state.sessions
  lastTrayMetaVersion = state.threadsMetaVersion
  lastTrayWorkspace = state.workspace?.path
  if (!window.pi?.tray) return
  const list = trayConversations(state.sessions, state.threads, state.workspace?.path)
  window.pi.tray.setConversations(list)
}
useAppStore.subscribe((state) => {
  pushTrayConversations(state)
})

/**
 * Copy the conversation on screen into a new one.
 *
 * The sidebar's duplicate and a branch asked for from the final answer use
 * the same clone; only the name and the toast say which action the reader
 * took. The copy's composer starts empty either way.
 */
async function cloneConversation(
  set: SetState,
  get: GetState,
  kind: 'copy' | 'branch'
): Promise<boolean> {
  if (get().duplicating || get().forking) return false
  const state = get()
  const run = state.run
  if (state.isStreaming || run.phase !== 'idle' || Boolean(run.compaction)) {
    get().showToast(
      kind === 'copy'
        ? 'Wait for the current turn to finish before duplicating'
        : 'Wait for the current turn to finish before branching',
      'warning'
    )
    return false
  }
  const owner = viewKeyOf(state)
  if (!owner) return false
  const origin =
    state.piState?.sessionName ||
    state.sessions.find((session) => session.file === state.activeSessionFile)?.preview ||
    'Conversation'
  set({ duplicating: true })
  try {
    const source = await get().ensureRuntime(owner, 'session-clone')
    sessionMutationSeq += 1
    const result = await tracedRpc<{ cancelled?: boolean; sessionFile?: string }>(
      source,
      'clone',
      undefined,
      undefined,
      'session-clone'
    )
    if (result?.cancelled) {
      get().showToast(
        kind === 'copy' ? 'The duplicate was cancelled' : 'The branch was cancelled',
        'warning'
      )
      return false
    }
    const key = result?.sessionFile ?? threadKey(owner)
    await get().refreshState(key)
    await get().hydrateSession(key, 'branch')
    await get().refreshForkTargets(key)
    // The copy would carry the same name, which makes the two hard to tell
    // apart in the list.
    const short = origin.length > 44 ? `${origin.slice(0, 43)}…` : origin
    await tracedRpc(
      key,
      'set_session_name',
      { name: `${short} · ${kind === 'copy' ? 'copy' : 'branch'}` },
      undefined,
      'session-clone'
    )
    await get().refreshSessions()
    get().showToast(kind === 'copy' ? 'Conversation duplicated' : 'Branched into a new conversation')
    return true
  } catch (error) {
    bindSet(set, get, owner)({ error: messageOf(error) })
    return false
  } finally {
    set({ duplicating: false })
  }
}

/**
 * The persisted entry id of a prompt that may have arrived live.
 *
 * A live user message has a timestamp and text but no entry id; the saved
 * branch is the authority that ties the bubble on screen to Pi's tree entry.
 * An ambiguous match is refused, because forking from the wrong prompt is
 * worse than not forking at all.
 */
async function resolveUserEntryId(owner: string, user: UserItem): Promise<string | undefined> {
  const valid = (id: string | undefined): id is string =>
    Boolean(id && /^[A-Za-z0-9_-]+$/.test(id))
  if (valid(user.entryId)) return user.entryId
  if (owner.startsWith('draft:')) return undefined
  const history = await window.pi.sessions.hydrate(owner, 'branch').catch(() => undefined)
  if (!history) return undefined
  const matches = history.messages.filter(
    (message) =>
      message.role === 'user' &&
      message.timestamp === user.timestamp &&
      textOf(message.content) === user.text
  )
  return matches.length === 1 && valid(matches[0].entryId) ? matches[0].entryId : undefined
}

/** Which end an edit takes: recalled for a second press, or sent again. */
type MessageEditMode = 'recall' | 'send'

/** A prompt image, as the transcript carries it back to the edit. */
type MessageEditImage = { data: string; mimeType: string }

/** What the rewind half of an edit hands to the arm that follows it. */
interface MessageEditRewind {
  key: string
  prompt: string
  images: MessageEditImage[]
  /** A turn that produced nothing: nothing behind it to recall or take back. */
  deadTurn: boolean
}

/**
 * Rewind the conversation's session tree to before the edited prompt.
 *
 * Both ends of an edit share this half: `editMessageFrom` recalls the prompt
 * into the composer for a second press, and `submitMessageEdit` — what the
 * transcript's in-place editor does — sends the edited text on the session that
 * was just rewound. The entry id, the branch read and the extension's own
 * restart live here once, so the two arms cannot drift.
 *
 * Returns null when the edit was refused or failed; a toast has been shown and
 * `forking` is cleared.
 */
async function rewindToMessageEdit(
  set: SetState,
  get: GetState,
  target: string | UserItem,
  text: string | undefined,
  images: MessageEditImage[]
): Promise<MessageEditRewind | null> {
  if (get().forking) return null
  if (get().isStreaming || get().run.phase !== 'idle' || get().run.compaction) {
    get().showToast('Wait for the current turn to finish before editing', 'warning')
    return null
  }
  const state = get()
  const owner = viewKeyOf(state)
  const user = typeof target === 'string' ? undefined : state.items.find(
    (item): item is UserItem => item.kind === 'user' && item.id === target.id
  )
  if (!owner || (typeof target !== 'string' && (!user || user.pending))) {
    get().showToast('This message cannot be edited', 'warning')
    return null
  }
  // A turn that never produced anything — the provider died, the process was
  // lost, or the app sat on a live run that never answered — has nothing to
  // recall: emptying the conversation and putting the prompt back in the
  // composer left the reader with a dead conversation and no way back (and a
  // new chat meant a second session file). Editing such a turn re-runs the
  // prompt in the conversation it belongs to, on the same session.
  const editedUserId = user?.id ?? (typeof target === 'string'
    ? state.items.find((item): item is UserItem => item.kind === 'user' && item.entryId === target)?.id
    : undefined)
  let deadTurn = false
  if (editedUserId) {
    const userIndex = state.items.findIndex((item) => item.kind === 'user' && item.id === editedUserId)
    deadTurn = userIndex >= 0
    for (let index = userIndex + 1; deadTurn && index < state.items.length; index += 1) {
      const item = state.items[index]
      if (item.kind === 'user') break
      if (item.kind === 'assistant' || item.kind === 'tool' || item.kind === 'bash') deadTurn = false
    }
  }
  set({ forking: true })
  let completed = false
  try {
    // Read the branch before moving its leaf. A match by entry ID gives
    // the same ancestry even if this read shares an earlier snapshot.
    const history = owner.startsWith('draft:') ? undefined : await window.pi.sessions.hydrate(owner, 'branch')
      .catch(() => undefined)
    let entryId = typeof target === 'string' ? target : user?.entryId
    if (!entryId && user && history) {
      // Live RPC messages have timestamps but no entry id. Read the saved
      // branch for a unique identity before rewinding.
      const matches = history.messages.filter(message =>
        message.role === 'user' && message.timestamp === user.timestamp && textOf(message.content) === user.text
      )
      if (matches.length === 1) entryId = matches[0].entryId
    }
    if (!entryId || !/^[A-Za-z0-9_-]+$/.test(entryId)) {
      get().showToast('This message cannot be edited', 'warning')
      return null
    }
    const saved = state.forkTargets.find((item) => item.entryId === entryId)
    const prompt = (user?.text ?? text ?? saved?.text ?? '').trim()
    const resolvedImages = user?.images ?? images
    const key = threadKey(owner)
    await get().ensureRuntime(owner, 'message-edit')
    // A running Pi process keeps the extension set it started with. If this
    // build added the rewind command after that process booted, restart it
    // before sending the command so the id is not treated as a chat prompt.
    const commandList = await tracedRpc<{ commands?: PiCommand[] }>(
      key,
      'get_commands',
      undefined,
      undefined,
      'message-edit'
    )
    if (
      !(commandList?.commands ?? []).some((command) => command.name === 'desktop-rewind') &&
      typeof window.pi.runtime.stop === 'function'
    ) {
      await window.pi.runtime.stop(key)
      await get().ensureRuntime(owner, 'message-edit-reload')
    }
    // Pi acknowledges extension prompts as handled even when the handler
    // threw, so watch for the command error before changing the view.
    const rewind: typeof pendingRewind = { sessionKey: key }
    pendingRewind = rewind
    const result = await tracedRpc<{ cancelled?: boolean; disposition?: string }>(
      key,
      'prompt',
      { message: `/desktop-rewind ${entryId}` },
      60_000,
      'message-edit'
    )
    if (rewind.error) throw new Error(rewind.error)
    if (result?.cancelled) {
      get().showToast('Editing was cancelled', 'warning')
      return null
    }
    if (result?.disposition !== 'handled') throw new Error('This message cannot be edited')
    const editIndex = history?.messages.findIndex(message => message.role === 'user' && message.entryId === entryId) ?? -1
    await get().refreshState(key)
    // The runtime returns only the compacted model context. Replay the
    // saved transcript up to the entry Pi just confirmed it could rewind.
    await get().reloadMessages(key, history && editIndex >= 0 ? {
      messages: history.messages.slice(0, editIndex),
      historyTruncated: history.historyTruncated,
      toolOutputsTruncated: history.toolOutputsTruncated
    } : undefined)
    completed = true
    return { key, prompt, images: resolvedImages, deadTurn }
  } catch (error) {
    const message = messageOf(error)
    bindSet(set, get, owner)({ error: message })
    get().showToast(message, 'error')
    return null
  } finally {
    pendingRewind = undefined
    // The arm that follows still holds `forking` (its own finally clears it).
    if (!completed) set({ forking: false })
  }
}

/**
 * Apply an edit after its rewind: recall the prompt, or send it again.
 *
 * The recall arm is the undoable door (`editMessageFrom`): the prompt goes back
 * into the composer and the abandoned branch stays in the session file until
 * something is sent. The send arm is the transcript's in-place editor
 * (`submitMessageEdit`): the edited text becomes the conversation's next turn,
 * which is what pressing Send on a message means.
 */
async function applyMessageEdit(
  set: SetState,
  get: GetState,
  mode: MessageEditMode,
  target: string | UserItem,
  text: string | undefined,
  images: MessageEditImage[]
): Promise<boolean> {
  // An empty submission is refused before the branch moves: the editor's Send
  // is disabled for it, and a session that rewound for nothing is a lost
  // conversation. An image-only prompt is the one empty text that is real.
  if (mode === 'send') {
    const hasImages = typeof target === 'string' ? false : target.images.length > 0
    if (!(text ?? '').trim() && !hasImages) return false
  }
  const edit = await rewindToMessageEdit(set, get, target, text, images)
  if (!edit) return false
  // The prompt and the pictures it carried go back into the composer — for the
  // recall arm, and for a send that could not leave after the rewind.
  const putPromptBack = (prompt: string): void => {
    if (edit.images.length > 0) {
      const previous = get().drafts[edit.key] ?? { text: '', images: [] }
      get().updateDraft(edit.key, {
        ...previous,
        images: edit.images.map((image, index) => ({
          type: 'image' as const,
          data: image.data,
          mimeType: image.mimeType,
          id: `edited-${Date.now().toString(36)}-${index}`,
          name: `image-${index + 1}`,
          bytes: Math.ceil((image.data.length * 3) / 4)
        }))
      })
    }
    if (prompt) get().insertIntoComposer(prompt, 'replace', edit.key)
  }
  try {
    if (mode === 'send') {
      // The editor's text is the edit; its images are the ones the prompt
      // already had.
      const prompt = (text ?? '').trim()
      if (!prompt && edit.images.length === 0) return false
      // A send lands in the conversation on screen, so a view that moved while
      // the rewind ran is refused rather than written into another session.
      // The text waits in the conversation it belongs to.
      if (threadKey(viewKeyOf(get())) !== edit.key) {
        putPromptBack(prompt)
        return false
      }
      if (await get().send(prompt, edit.images)) return true
      // The branch has already moved, so the editor is gone; keep the text the
      // reader typed instead of dropping it.
      putPromptBack(prompt)
      return false
    }
    // The rewind is done, so the branch behind the prompt is gone; a dead turn
    // has no reason to wait for a second press. Send the edited prompt here,
    // on the session that was just rewound, so the conversation (and its
    // JSONL) continues instead of a new one being born from the edit.
    if (edit.deadTurn && (edit.prompt || edit.images.length > 0) && threadKey(viewKeyOf(get())) === edit.key) {
      const sent = await get().send(edit.prompt, edit.images)
      if (sent) {
        get().showToast('Message re-sent in this conversation')
        return true
      }
    }
    putPromptBack(edit.prompt)
    // The branch behind the edited message is still in the session file, so
    // the edit can be taken back until something is sent from here.
    bindSet(set, get, edit.key)({ rewindUndo: true })
    get().showToast('Message recalled for editing')
    return true
  } finally {
    set({ forking: false })
  }
}

const THINKING_LEVEL_LABELS: Record<string, string> = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Xhigh',
  max: 'Max'
}

function localizedThinkingLevel(level: string, language: AppLanguage): string {
  const label = THINKING_LEVEL_LABELS[level.toLowerCase()]
  return label ? translate(label, language) : level
}

function messageOf(error: unknown): string {
  return errorText(error)
}

function rgbToHex(r: number, g: number, b: number): string {
  const part = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')
  return `#${part(r)}${part(g)}${part(b)}`
}

const DEFAULT_CANVAS_DARK = { r: 22, g: 24, b: 29 }
const DEFAULT_CANVAS_LIGHT = { r: 255, g: 255, b: 255 }
const DEFAULT_ACCENT_DARK = { r: 76, g: 154, b: 255 }
const DEFAULT_ACCENT_LIGHT = { r: 41, g: 41, b: 41 }
const RGB_WHITE = { r: 255, g: 255, b: 255 }
const RGB_BLACK = { r: 0, g: 0, b: 0 }

function parseHexOrRgbColor(color: string): { r: number; g: number; b: number; a: number } | null {
  const value = color.trim()
  const hex6 = /^#([0-9a-f]{6})$/i.exec(value)
  if (hex6) {
    const raw = hex6[1]
    return {
      r: Number.parseInt(raw.slice(0, 2), 16),
      g: Number.parseInt(raw.slice(2, 4), 16),
      b: Number.parseInt(raw.slice(4, 6), 16),
      a: 1
    }
  }
  const hex3 = /^#([0-9a-f]{3})$/i.exec(value)
  if (hex3) {
    const raw = hex3[1]
    return {
      r: Number.parseInt(raw[0] + raw[0], 16),
      g: Number.parseInt(raw[1] + raw[1], 16),
      b: Number.parseInt(raw[2] + raw[2], 16),
      a: 1
    }
  }
  const rgb = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d+(?:\.\d+)?))?\s*\)$/i.exec(value)
  if (rgb) {
    return {
      r: Math.min(255, Math.max(0, Number(rgb[1]))),
      g: Math.min(255, Math.max(0, Number(rgb[2]))),
      b: Math.min(255, Math.max(0, Number(rgb[3]))),
      a: rgb[4] !== undefined ? Math.min(1, Math.max(0, Number(rgb[4]))) : 1
    }
  }
  return null
}

function resolveColorChannels(color: string): { r: number; g: number; b: number; a: number } | null {
  return parseHexOrRgbColor(color) ?? resolveCssColor(color)
}

function mixRgb(
  base: { r: number; g: number; b: number },
  toward: { r: number; g: number; b: number },
  weight: number
): { r: number; g: number; b: number } {
  const keep = 1 - weight
  return {
    r: Math.round(base.r * keep + toward.r * weight),
    g: Math.round(base.g * keep + toward.g * weight),
    b: Math.round(base.b * keep + toward.b * weight)
  }
}

/**
 * Derive an accessible foreground accent for links, file references, and active
 * text when `--accent` fails contrast against the active canvas or its
 * `--accent-soft` badge fill (`15%` accent over canvas). Returns `null` when
 * `--accent` already clears the floor (`>= 4.5:1`, or `>= 7:1` in High
 * Contrast) on both surfaces so CSS keeps `--accent-text: var(--accent)`.
 */
export function accessibleAccentText(
  accent: { r: number; g: number; b: number },
  canvas: { r: number; g: number; b: number },
  dark: boolean,
  highContrast: boolean
): string | null {
  const target = highContrast ? 7 : 4.5
  const accentSoft = mixRgb(canvas, accent, 0.15)
  const minContrast = (color: { r: number; g: number; b: number }) =>
    Math.min(contrastRatio(color, canvas), contrastRatio(color, accentSoft))
  if (minContrast(accent) >= target) return null
  const preferred = dark ? RGB_WHITE : RGB_BLACK
  const alternate = dark ? RGB_BLACK : RGB_WHITE
  const toward =
    minContrast(preferred) >= target ||
    minContrast(preferred) >= minContrast(alternate)
      ? preferred
      : alternate
  let lo = 0
  let hi = 1
  let best = toward
  for (let step = 0; step < 12; step += 1) {
    const mid = (lo + hi) / 2
    const candidate = mixRgb(accent, toward, mid)
    if (minContrast(candidate) >= target) {
      best = candidate
      hi = mid
    } else {
      lo = mid
    }
  }
  return rgbToHex(best.r, best.g, best.b)
}

let colorProbeCanvas: HTMLCanvasElement | null = null

/**
 * Turn any CSS colour string — including the `color(srgb …)` form Chromium
 * resolves `color-mix(...)` to — into opaque-capable rgba channels. A canvas is
 * the only reliable normaliser: hand-parsing every CSS colour grammar, or even
 * `rgba()`, misses the serialisation `getComputedStyle` actually produces.
 */
function parseCssColor(color: string): { r: number; g: number; b: number; a: number } | null {
  const value = color.trim()
  if (!value || typeof document === 'undefined') return null
  if (!colorProbeCanvas) colorProbeCanvas = document.createElement('canvas')
  const ctx = colorProbeCanvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  // The setter ignores an unparseable colour and keeps the sentinel, which is
  // how we detect a value the browser will not accept.
  ctx.fillStyle = '#123456'
  ctx.fillStyle = value
  if (ctx.fillStyle === '#123456') return null
  ctx.clearRect(0, 0, 1, 1)
  ctx.fillRect(0, 0, 1, 1)
  const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
  return { r, g, b, a: a / 255 }
}

/**
 * Resolve a CSS colour expression — often a token whose value is itself a
 * `color-mix(...)` — to concrete channels. A throwaway element lets the browser
 * do the mixing, which the renderer could not replicate for arbitrary palettes.
 */
function resolveCssColor(expression: string): { r: number; g: number; b: number; a: number } | null {
  const trimmed = expression.trim()
  if (!trimmed || typeof document === 'undefined' || !document.body) return null
  const probe = document.createElement('span')
  probe.style.color = trimmed
  probe.style.position = 'absolute'
  probe.style.opacity = '0'
  probe.style.pointerEvents = 'none'
  document.body.appendChild(probe)
  const computed = getComputedStyle(probe).color
  probe.remove()
  return parseCssColor(computed)
}

type Rgba = { r: number; g: number; b: number; a: number }

/** The colour a translucent layer leaves on an opaque backdrop. */
function compositeOver(layer: Rgba, base: Rgba): Rgba {
  const keep = 1 - layer.a
  return {
    r: layer.r * layer.a + base.r * keep,
    g: layer.g * layer.a + base.g * keep,
    b: layer.b * layer.a + base.b * keep,
    a: 1
  }
}

let chromeWatcher: MutationObserver | null = null
let chromeOverlayCount = -1
// The watcher outlives the appearance pass that installed it, so it reads the
// theme from here rather than from a captured argument.
let chromeDark = false

/** Full-window layers: whatever paints here also paints under the native controls. */
const CHROME_OVERLAYS = '.modal-layer, .lightbox-layer, .mermaid-layer'

/**
 * The native title-bar buttons sit above the web content, so a full-window
 * scrim cannot swallow their clicks. Only the close button is gated on the same
 * overlay count the strip colour watches: a layer that waits on an answer must
 * not be hidden behind its own scrim. Minimize and maximize keep working — the
 * reader can move the window aside while a settings page or a dialog is open.
 */
function syncWindowControls(): void {
  if (typeof window.pi?.app?.setWindowClosable !== 'function') return
  const count = typeof document !== 'undefined' && typeof document.querySelectorAll === 'function'
    ? document.querySelectorAll(CHROME_OVERLAYS).length
    : 0
  void window.pi.app.setWindowClosable(count === 0)
}

/**
 * The native window controls are drawn by the OS over the top-right corner of
 * the web content, so their colour has to be what the page actually paints
 * there. The strip is the chrome token — and while a dialog is open it is the
 * scrim over that chrome, because the modal layer covers the whole window.
 */
function syncWindowChrome(dark: boolean): void {
  syncWindowControls()
  // The store also runs in the unit tests, where there is no layout engine
  // to read a computed style from. The native controls then keep the theme
  // default instead of a colour that was never measured.
  if (typeof getComputedStyle !== 'function' || typeof document.querySelectorAll !== 'function') {
    void window.pi.app.setTheme(dark ? 'dark' : 'light')
    return
  }
  const rootStyles = getComputedStyle(document.documentElement)
  const chrome = resolveCssColor(rootStyles.getPropertyValue('--chrome-bg'))
  if (!chrome) {
    void window.pi.app.setTheme(dark ? 'dark' : 'light')
    return
  }
  const muted = resolveCssColor(rootStyles.getPropertyValue('--text-muted'))
  let base = chrome
  for (const layer of Array.from(document.querySelectorAll(CHROME_OVERLAYS))) {
    const scrim = parseCssColor(getComputedStyle(layer).backgroundColor)
    if (scrim && scrim.a > 0) base = compositeOver(scrim, base)
  }
  void window.pi.app.setTheme(dark ? 'dark' : 'light', {
    color: rgbToHex(base.r, base.g, base.b),
    // The menu glyphs sit on this strip, so a translucent --text-muted is
    // composited down to the opaque colour the native buttons should use.
    symbolColor: muted
      ? rgbToHex(
          muted.r * muted.a + base.r * (1 - muted.a),
          muted.g * muted.a + base.g * (1 - muted.a),
          muted.b * muted.a + base.b * (1 - muted.a)
        )
      : dark
        ? '#9da4b2'
        : '#686868'
  })
}

/**
 * A dialog being opened or closed is the one appearance change the store is not
 * told about, so watch the DOM for it. The layer fades in, hence the second pass
 * — measuring while it is still transparent would keep the bare chrome.
 */
function watchChromeOverlays(): void {
  if (chromeWatcher || typeof MutationObserver === 'undefined') return
  // Streaming text mutates the DOM on every frame, so skip subtrees that never
  // host non-portaled full-window layers (Lightbox and Mermaid fullscreen portal
  // directly to document.body) and avoid array allocations / subtree queries on
  // text or leaf nodes.
  const NON_OVERLAY_SUBTREES = '.assistant__text, .thinking__body, .terminal-pane'
  const isOverlayElement = (node: Element): boolean =>
    node.classList.contains('modal-layer') ||
    node.classList.contains('lightbox-layer') ||
    node.classList.contains('mermaid-layer')
  const listTouchesLayer = (nodes: NodeList): boolean => {
    for (let index = 0; index < nodes.length; index += 1) {
      const node = nodes[index]
      if (node.nodeType !== 1) continue
      const element = node as Element
      if (isOverlayElement(element)) return true
      if (element.firstElementChild !== null && element.querySelector(CHROME_OVERLAYS)) return true
    }
    return false
  }
  const touchesLayer = (records: MutationRecord[]): boolean => {
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index]
      const target = record.target
      if (target instanceof Element && target.closest(NON_OVERLAY_SUBTREES)) continue
      if (listTouchesLayer(record.addedNodes) || listTouchesLayer(record.removedNodes)) return true
    }
    return false
  }
  const repaint = (records: MutationRecord[]) => {
    if (!touchesLayer(records)) return
    const count = document.querySelectorAll(CHROME_OVERLAYS).length
    if (count === chromeOverlayCount) return
    chromeOverlayCount = count
    syncWindowChrome(chromeDark)
    window.setTimeout(() => {
      if (document.querySelectorAll(CHROME_OVERLAYS).length === chromeOverlayCount) {
        syncWindowChrome(chromeDark)
      }
    }, 240)
  }
  chromeWatcher = new MutationObserver(repaint)
  chromeWatcher.observe(document.documentElement, { childList: true, subtree: true })
}

const appearanceSignatureByRoot = new WeakMap<Element, string>()

export function applyAppearance(
  settings: AppSettings,
  forcedTheme?: 'light' | 'dark' | 'system'
): void {
  const root = document.documentElement
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches
  // A development flag can force the theme for one run. The stored setting
  // stays untouched, so the app goes back to the user's theme afterwards.
  const theme = forcedTheme ?? settings.theme
  const dark = theme === 'dark' || (theme === 'system' && prefersDark)
  const signature = [
    dark ? '1' : '0',
    settings.fontScale ?? 1,
    settings.themeTone ?? '',
    settings.accentColor ?? '',
    settings.customBg ?? '',
    settings.customFg ?? '',
    settings.fontFamily ?? 'system',
    settings.reduceMotion === true ? 'reduce' : 'system'
  ].join('\u0000')
  if (appearanceSignatureByRoot.get(root) === signature) {
    watchChromeOverlays()
    return
  }
  appearanceSignatureByRoot.set(root, signature)
  root.dataset.theme = dark ? 'dark' : 'light'
  root.style.setProperty('--font-scale', String(settings.fontScale ?? 1))
  // The Appearance switch repeats what the platform preference does; the
  // stylesheets answer the attribute, and the motion helpers read the flag, so
  // both the eased scrolls and the CSS transitions stop together.
  const reduceMotion = settings.reduceMotion === true
  if (reduceMotion) root.dataset.reduceMotion = 'true'
  else delete root.dataset.reduceMotion
  setForcedReducedMotion(reduceMotion)

  const remove = (prop: string) => {
    if (typeof root.style?.removeProperty === 'function') {
      root.style.removeProperty(prop)
    } else if (typeof root.style?.setProperty === 'function') {
      root.style.setProperty(prop, '')
    }
  }

  // Tone: the appearance picker has only two levels — normal (no override)
  // and high contrast (raised ink/border contrast).
  if (settings.themeTone === 'contrast') {
    root.dataset.tone = 'contrast'
  } else {
    delete root.dataset.tone
  }

  // Accent color
  const accentInkColor = settings.accentColor ? resolveColorChannels(settings.accentColor) : null
  if (settings.accentColor) {
    root.style.setProperty('--accent', settings.accentColor)
    root.style.setProperty('--focus-ring', settings.accentColor)
    root.style.setProperty('--accent-hover', `color-mix(in srgb, var(--accent) 88%, ${dark ? '#ffffff' : '#000000'})`)
    root.style.setProperty('--accent-soft', `color-mix(in srgb, var(--accent) 15%, transparent)`)
    root.style.setProperty('--accent-line', `color-mix(in srgb, var(--accent) 35%, transparent)`)
    root.style.setProperty('--accent-glow', `0 0 0 3px color-mix(in srgb, var(--accent) 20%, transparent)`)
    // The ink written on a filled accent (primary buttons, the update button's
    // ring) has to follow the accent the reader picked, not the theme's static
    // one: a pale accent with white ink made the ring vanish into its own fill.
    if (accentInkColor) root.style.setProperty('--accent-contrast', accentInk(accentInkColor))
    else remove('--accent-contrast')
  } else {
    remove('--accent')
    remove('--focus-ring')
    remove('--accent-hover')
    remove('--accent-soft')
    remove('--accent-line')
    remove('--accent-glow')
    remove('--accent-contrast')
  }

  // Foreground accent text (links, file refs, active labels) must meet WCAG AA
  // (>= 4.5:1, or >= 7:1 in High Contrast) against the active canvas while
  // leaving `--accent` unchanged for filled controls.
  const effectiveAccent = settings.accentColor
    ? accentInkColor
    : (dark ? DEFAULT_ACCENT_DARK : DEFAULT_ACCENT_LIGHT)
  const effectiveCanvas = settings.customBg
    ? resolveColorChannels(settings.customBg)
    : (dark ? DEFAULT_CANVAS_DARK : DEFAULT_CANVAS_LIGHT)
  const accentText =
    effectiveAccent && effectiveCanvas
      ? accessibleAccentText(effectiveAccent, effectiveCanvas, dark, settings.themeTone === 'contrast')
      : null
  if (accentText) root.style.setProperty('--accent-text', accentText)
  else remove('--accent-text')

  // Custom Background
  if (settings.customBg) {
    root.style.setProperty('--surface-canvas', settings.customBg)
    root.style.setProperty('--surface-raised', settings.customBg)
    root.style.setProperty('--surface-overlay', settings.customBg)
    root.style.setProperty('--bg', settings.customBg)
    root.style.setProperty('--surface-chrome', `color-mix(in srgb, var(--surface-canvas) 92%, ${dark ? '#000000' : '#e8e8e8'})`)
    root.style.setProperty('--chrome-bg', `color-mix(in srgb, var(--surface-canvas) 90%, ${dark ? '#000000' : '#e0e0e0'})`)
    root.style.setProperty('--sidebar-bg', `color-mix(in srgb, var(--surface-canvas) 94%, ${dark ? '#000000' : '#f0f0f0'})`)
    root.style.setProperty('--surface-sunken', `color-mix(in srgb, var(--surface-canvas) 85%, ${dark ? '#000000' : '#dedede'})`)
    root.style.setProperty('--bg-hover', `color-mix(in srgb, var(--surface-canvas) 88%, ${dark ? '#ffffff' : '#000000'})`)
    root.style.setProperty('--bg-active', `color-mix(in srgb, var(--surface-canvas) 80%, ${dark ? '#ffffff' : '#000000'})`)
  } else {
    remove('--surface-canvas')
    remove('--surface-raised')
    remove('--surface-overlay')
    remove('--bg')
    remove('--surface-chrome')
    remove('--chrome-bg')
    remove('--sidebar-bg')
    remove('--surface-sunken')
    remove('--bg-hover')
    remove('--bg-active')
  }

  // Custom Foreground. High-contrast tone owns the text ramp via
  // `:root[data-tone='contrast']` in tokens.css; inline `--text-*` overrides
  // would otherwise shadow it whenever a theme preset writes `customFg`.
  if (settings.customFg && settings.themeTone !== 'contrast') {
    // Keep every derived text tier >= 4.5:1 across all presets in both modes.
    const secondaryMix = dark ? 70 : 78
    const tertiaryMix = dark ? 62 : 72
    root.style.setProperty('--text-primary', settings.customFg)
    root.style.setProperty('--text', settings.customFg)
    root.style.setProperty('--text-secondary', `color-mix(in srgb, var(--text-primary) ${secondaryMix}%, transparent)`)
    root.style.setProperty('--text-tertiary', `color-mix(in srgb, var(--text-primary) ${tertiaryMix}%, transparent)`)
    root.style.setProperty('--text-muted', `color-mix(in srgb, var(--text-primary) ${secondaryMix}%, transparent)`)
    root.style.setProperty('--text-faint', `color-mix(in srgb, var(--text-primary) ${tertiaryMix}%, transparent)`)
  } else {
    remove('--text-primary')
    remove('--text')
    remove('--text-secondary')
    remove('--text-tertiary')
    remove('--text-muted')
    remove('--text-faint')
  }

  // Custom Font
  const fontStack = uiFontStack(settings.fontFamily)
  if (fontStack) {
    for (const property of FONT_STACK_PROPERTIES) root.style.setProperty(property, fontStack)
  } else {
    for (const property of FONT_STACK_PROPERTIES) remove(property)
  }

  // Hand the browser's resolved colours to the main process: a custom
  // background, a tone change or an open dialog all move the strip the native
  // buttons share with the menu bar.
  chromeDark = dark
  chromeOverlayCount =
    typeof document.querySelectorAll === 'function' ? document.querySelectorAll(CHROME_OVERLAYS).length : 0
  watchChromeOverlays()
  syncWindowChrome(dark)
}

function pendingDialogsFor(thread?: SessionThread, fallback?: ExtensionUiRequest): ExtensionUiRequest[] {
  if (thread) {
    if (thread.uiRequest === undefined) return []
    return thread.uiRequests?.length ? thread.uiRequests : [thread.uiRequest]
  }
  return fallback ? [fallback] : []
}

function phaseAfterDialog(
  state: { items: ThreadItem[]; run: RunState; retry?: RetryState },
  remainingQueueLength: number
): RunPhase {
  if (state.run.phase === 'aborting') return 'aborting'
  if (remainingQueueLength > 0) return 'waiting_approval'
  if (state.run.settled) return 'idle'
  if (state.retry) return 'retrying'
  if (state.items.some((item) => item.kind === 'tool' && item.status === 'running')) return 'tool_running'
  if (state.run.firstTokenAt !== undefined && state.run.messageGenerationStartedAt !== undefined) {
    return 'generating'
  }
  return 'working'
}

function replaceUiStatus(statuses: UiStatusEntry[], key: string, text: string): UiStatusEntry[] {
  const remaining = statuses.filter((entry) => entry.key !== key)
  if (text) remaining.push({ key, text })
  return remaining
}

const projectedThreadCache = new WeakMap<SessionThread, Pick<AppStore, (typeof THREAD_KEYS)[number]>>()

function projectThread(thread: SessionThread): Pick<AppStore, (typeof THREAD_KEYS)[number]> {
  const cached = projectedThreadCache.get(thread)
  if (cached) return cached
  const uiRequests = pendingDialogsFor(thread)
  const projected = {
    items: thread.items,
    historyLoaded: thread.historyLoaded,
    historyTruncated: thread.historyTruncated === true,
    run: thread.run,
    isStreaming: thread.isStreaming,
    transport: thread.transport,
    uiRequest: uiRequests[0],
    uiRequests,
    clientKey: thread.clientKey || '',
    cwdWait: thread.cwdWait,
    uiStatuses: thread.uiStatuses,
    uiWidgets: thread.uiWidgets,
    uiTitle: thread.uiTitle,
    queue: thread.queue,
    retry: thread.retry,
    piState: thread.piState,
    stats: thread.stats,
    contextBreakdown: thread.contextBreakdown,
    error: thread.error,
    status: thread.status,
    forkTargets: thread.forkTargets,
    rewindUndo: thread.rewindUndo,
    agentMode: thread.agentMode ?? 'default',
    hasLiveTaskMode: thread.hasLiveTaskMode,
    models: thread.models ?? [],
    thinkingLevels: thread.thinkingLevels ?? [],
    commands: thread.commands ?? APP_COMMANDS,
    submitSeq: thread.submitSeq ?? 0,
    notice: thread.notice
  }
  projectedThreadCache.set(thread, projected)
  return projected
}

const EMPTY_THREAD_PROJECTION = projectThread(emptyThread())

function threadFromPatch(base: SessionThread, patch: Partial<AppStore>): SessionThread {
  const next = { ...base, version: base.version + 1 } as SessionThread
  const record = next as unknown as Record<string, unknown>
  for (const key of THREAD_KEYS) {
    if (key in patch) record[key] = patch[key]
  }
  return next
}

/** Tracks deleted session keys to prevent late events from resurrecting them. */
const deletedSessionKeys = new Set<string>()

function bindGet(get: GetState, owner: string): GetState {
  let lastState: AppStore | undefined
  let lastKey: string | undefined
  let lastProjected: AppStore | undefined
  return () => {
    const state = get()
    const key = threadKey(owner)
    if (lastState === state && lastKey === key && lastProjected !== undefined) {
      return lastProjected
    }
    const thread = state.threads[key]
    let result: AppStore
    if (!thread) {
      const viewCanonical = viewKeyOf(state) ? threadKey(viewKeyOf(state)) : ''
      if (key && (deletedSessionKeys.has(key) || key !== viewCanonical)) {
        // Isolate uncreated/deleted background keys from the currently viewed session's state.
        result = {
          ...state,
          ...EMPTY_THREAD_PROJECTION,
          activeSessionFile: key.startsWith('draft:') ? undefined : key,
          draftId: key.startsWith('draft:') ? key : undefined
        }
      } else {
        result = state
      }
    } else {
      result = {
        ...state,
        ...projectThread(thread),
        activeSessionFile: key.startsWith('draft:') ? undefined : key,
        draftId: key.startsWith('draft:') ? key : undefined
      }
    }
    lastState = state
    lastKey = key
    lastProjected = result
    return result
  }
}

function bindSet(
  set: SetState,
  get: GetState,
  owner: string,
  options?: RevisionOptions
): SetState {
  return (partial, callOptions) => {
    const state = get()
    const key = threadKey(owner)
    const base = state.threads[key]
    if (key && !base && deletedSessionKeys.has(key)) return
    // A background key has no thread yet, and its folder is not necessarily
    // the one on screen. Leave the cwd blank so the runtime's own status fills
    // it, instead of pointing the row at whichever project the reader opened.
    const thread = base ?? emptyThread()
    const patch = typeof partial === 'function' ? partial({ ...state, ...projectThread(thread) }) : partial
    if (!patch) return
    let hasKey = false
    for (const _key in patch) {
      hasKey = true
      break
    }
    if (!hasKey) return
    const next = threadFromPatch(thread, patch)
    const threads = { ...state.threads, ...(key ? { [key]: next } : {}) }
    const viewKey = viewKeyOf(state)
    const viewCanonical = viewKey ? threadKey(viewKey) : ''
    const mergedOptions = callOptions ?? options
    if (!key || key === viewKey || (viewCanonical && key === viewCanonical)) {
      set({ ...patch, threads }, mergedOptions)
    } else {
      set({ threads }, mergedOptions)
    }
  }
}

function sameCreatedPullRequests(
  a: readonly CreatedPullRequest[],
  b: readonly CreatedPullRequest[]
): boolean {
  return a.length === b.length &&
    a.every((entry, index) => entry.number === b[index].number && entry.url === b[index].url)
}

/**
 * Record that `key`'s run opened `created`.
 *
 * A repeat is a no-op, so a replayed or duplicated event costs no write.
 */
function rememberCreatedPullRequest(
  key: string,
  created: CreatedPullRequest,
  set: SetState,
  get: GetState
): void {
  const index = get().createdPullRequests
  const current = index[key] ?? []
  const next = mergeCreatedPullRequests(current, [created])
  if (sameCreatedPullRequests(current, next)) return
  const createdPullRequests = { ...index, [key]: next }
  saveCreatedPullRequests(createdPullRequests)
  set({ createdPullRequests })
}

/**
 * Old builds missed structured tool results entirely. Rebuild the missing
 * index on original sessions only. Forks can enrich an existing attribution
 * but must not inherit the parent's creations from copied messages.
 */
function backfillCreatedPullRequests(
  key: string,
  items: readonly ThreadItem[],
  set: SetState,
  get: GetState,
  originalSession: boolean
): void {
  const current = get().createdPullRequests[key] ?? []
  if (!originalSession && !current.some((entry) => !entry.url)) return
  const found = createdPullRequestsInItems(items)
  if (!found.length) return
  const next = originalSession
    ? mergeCreatedPullRequests(found, current)
    : current.map((entry) => entry.url ? entry : found.find((pr) => pr.number === entry.number) ?? entry)
  if (sameCreatedPullRequests(current, next)) return
  const createdPullRequests = { ...get().createdPullRequests, [key]: next }
  saveCreatedPullRequests(createdPullRequests)
  set({ createdPullRequests })
}

function rekeyThread(
  set: SetState,
  get: GetState,
  from: string,
  to: string,
  replace = false
): void {
  from = threadKey(from)
  drainPending(from)
  if (from === to) return
  const shouldMove = replace || from.startsWith('draft:')
  rekeyStreamState(from, to, shouldMove)

  const state = get()
  const isSide = isSideKeyInState(from, state) || isSideSessionKey(to)
  const thread = state.threads[from]
  const threads = { ...state.threads }
  let nextDrafts: Record<string, ComposerDraft> | undefined
  let nextSideByMainKey: Record<string, string> | undefined
  let nextSideParentByKey: Record<string, string> | undefined
  let nextSideModelOverrides: Record<string, SideModelOverride> | undefined
  let nextSideThinkingOverrides: Record<string, string> | undefined
  let nextSideQuotes: Record<string, SideChatReference[]> | undefined
  let nextSideNotices: Record<string, SessionNotice> | undefined
  let nextHydratingSessions: Record<string, true> | undefined
  let nextComposerTexts: Record<string, string> | undefined
  let nextComposerInserts: Record<string, { text: string; seq: number; mode?: 'append' | 'replace' }> | undefined

  if (shouldMove) {
    const stateRefreshRequest = refreshStateRequests.get(from)
    if (stateRefreshRequest !== undefined) {
      const targetRequest = refreshStateRequests.get(to)
      if (targetRequest === undefined || stateRefreshRequest > targetRequest) {
        refreshStateRequests.set(to, stateRefreshRequest)
      }
      refreshStateRequests.delete(from)
    }
    const bashCount = inlineBashCounts.get(from)
    if (bashCount !== undefined) {
      inlineBashCounts.set(to, (inlineBashCounts.get(to) ?? 0) + bashCount)
      inlineBashCounts.delete(from)
    }
    if (compactionInFlight.has(from)) {
      compactionInFlight.delete(from)
      compactionInFlight.add(to)
    }
    const pendingModel = pendingModelSelections.get(from)
    if (pendingModel) {
      pendingModelSelections.delete(from)
      if (!pendingModelSelections.has(to)) pendingModelSelections.set(to, pendingModel)
    }
    const pendingThinking = pendingThinkingSelections.get(from)
    if (pendingThinking) {
      pendingThinkingSelections.delete(from)
      if (!pendingThinkingSelections.has(to)) pendingThinkingSelections.set(to, pendingThinking)
    }
    migrateStagedSideTurnRefs(from, to)
    migrateToolStarts(from, to)
    // The reader's place belongs to the conversation, not to whether Pi has
    // written it to disk yet; carry it across the draft→file rename.
    migrateScrollMemory(from, to)
    migrateViewState(from, to)
    migrateSessionTiming(from, to)
    migrateRunStart(from, to)
    migrateQueuedPrompts(from, to)
    // What the draft opened is the same conversation once Pi writes its file,
    // so the attribution follows the key rather than staying on the draft id.
    if (from in state.createdPullRequests) {
      const createdPullRequests = { ...state.createdPullRequests }
      createdPullRequests[to] = mergeCreatedPullRequests(
        createdPullRequests[to],
        createdPullRequests[from]
      )
      delete createdPullRequests[from]
      saveCreatedPullRequests(createdPullRequests)
      set({ createdPullRequests })
    }
    const aliases = [...(threadAliasesByTarget.get(from) ?? [])]
    for (const alias of aliases) {
      migrateScrollMemory(alias, to)
      migrateViewState(alias, to)
    }
    if (from in state.drafts) {
      nextDrafts = { ...state.drafts }
      const sourceDraft = nextDrafts[from]
      delete nextDrafts[from]
      if (
        !nextDrafts[to] ||
        (!nextDrafts[to].text &&
          nextDrafts[to].images.length === 0 &&
          (nextDrafts[to].files?.length ?? 0) === 0)
      ) {
        nextDrafts[to] = sourceDraft
      }
    }
    if (from in state.hydratingSessions) {
      nextHydratingSessions = { ...state.hydratingSessions, [to]: true }
      delete nextHydratingSessions[from]
    }
    if (from in state.composerTexts) {
      nextComposerTexts = { ...state.composerTexts }
      const sourceText = nextComposerTexts[from]
      delete nextComposerTexts[from]
      if (!(to in nextComposerTexts)) nextComposerTexts[to] = sourceText
    }
    if (from in state.composerInserts) {
      nextComposerInserts = { ...state.composerInserts }
      const sourceInsert = nextComposerInserts[from]
      delete nextComposerInserts[from]
      if (!(to in nextComposerInserts)) nextComposerInserts[to] = sourceInsert
    }
    if (isSide) {
      const parentKey = state.sideParentByKey[from]
      if (parentKey) {
        nextSideParentByKey = { ...state.sideParentByKey, [to]: parentKey }
        delete nextSideParentByKey[from]
        if (state.sideByMainKey[parentKey] === from) {
          nextSideByMainKey = { ...state.sideByMainKey, [parentKey]: to }
        }
      }
      if (from in state.sideModelOverrides) {
        nextSideModelOverrides = { ...state.sideModelOverrides }
        const sourceOverride = nextSideModelOverrides[from]
        delete nextSideModelOverrides[from]
        if (!(to in nextSideModelOverrides)) nextSideModelOverrides[to] = sourceOverride
      }
      if (from in state.sideThinkingOverrides) {
        nextSideThinkingOverrides = { ...state.sideThinkingOverrides }
        const sourceThinking = nextSideThinkingOverrides[from]
        delete nextSideThinkingOverrides[from]
        if (!(to in nextSideThinkingOverrides)) nextSideThinkingOverrides[to] = sourceThinking
      }
      if (from in state.sideQuotes) {
        nextSideQuotes = { ...state.sideQuotes }
        const sourceQuotes = nextSideQuotes[from]
        delete nextSideQuotes[from]
        if (!(to in nextSideQuotes)) nextSideQuotes[to] = sourceQuotes
      }
      if (from in state.sideNotices) {
        nextSideNotices = { ...state.sideNotices }
        const sourceNotice = nextSideNotices[from]
        delete nextSideNotices[from]
        if (!(to in nextSideNotices)) nextSideNotices[to] = sourceNotice
      }
    } else if (from in state.sideByMainKey) {
      const boundSide = state.sideByMainKey[from]
      nextSideByMainKey = { ...state.sideByMainKey, [to]: boundSide }
      delete nextSideByMainKey[from]
      nextSideParentByKey = { ...state.sideParentByKey, [boundSide]: to }
      if (boundSide in state.sideQuotes) {
        const updatedQuotes = state.sideQuotes[boundSide].map((ref) =>
          ref.sourceMainKey === from ? { ...ref, sourceMainKey: to } : ref
        )
        nextSideQuotes = { ...state.sideQuotes, [boundSide]: updatedQuotes }
      }
    }
    if (thread) {
      delete threads[from]
      for (const alias of aliases) setThreadAlias(alias, to)
      setThreadAlias(from, to)
      threads[to] = thread
    }
  } else if (thread) {
    // A fork or clone branches a second conversation while leaving the original
    // file intact on disk, so it gets its own fresh clientKey instead of moving
    // or aliasing `from`'s view state, scroll memory, timing, or drafts.
    threads[to] ??= {
      ...thread,
      items: [],
      historyLoaded: false,
      historyTruncated: false,
      contextBreakdown: undefined,
      forkTargets: [],
      rewindUndo: undefined,
      clientKey: mintClientKey(),
      notice: undefined,
      error: undefined,
      cwdWait: undefined,
      isStreaming: false,
      uiRequest: undefined,
      uiRequests: [],
      queue: { steering: [], followUp: [] },
      retry: undefined,
      run: IDLE_RUN
    }
  }

  const targetThread = threads[to]
  const viewing = !isSide && (state.draftId === from || state.activeSessionFile === from)
  const viewingSide =
    isSide &&
    Boolean(
      state.sideSessionKey &&
        (state.sideSessionKey === from || threadKey(state.sideSessionKey) === from)
    )
  const loadBranch = !shouldMove && !isSide && targetThread && needsSessionHydration(to, targetThread)
  if (loadBranch) {
    nextHydratingSessions = { ...(nextHydratingSessions ?? state.hydratingSessions), [to]: true }
  }
  if (shouldMove && from.startsWith('draft:')) {
    if (isSide) {
      if (nextDrafts) persistDraftSnapshot(state, nextDrafts)
    } else {
      const promotedCwd =
        targetThread?.status.cwd ??
        sessionByFile(state.sessions, to)?.cwd
      persistPromotedDraft(state, from, nextDrafts ?? state.drafts, to, promotedCwd)
    }
  }
  const resetSideForMainBranch = !shouldMove && !isSide && viewing
  if (resetSideForMainBranch) {
    cancelScheduledSidePrewarm()
    stopPrewarmOnlyRuntime(state.sideSessionKey)
  }
  set({
    threads,
    ...(nextDrafts ? { drafts: nextDrafts } : {}),
    ...(nextSideByMainKey ? { sideByMainKey: nextSideByMainKey } : {}),
    ...(nextSideParentByKey ? { sideParentByKey: nextSideParentByKey } : {}),
    ...(nextSideModelOverrides ? { sideModelOverrides: nextSideModelOverrides } : {}),
    ...(nextSideThinkingOverrides ? { sideThinkingOverrides: nextSideThinkingOverrides } : {}),
    ...(nextSideQuotes ? { sideQuotes: nextSideQuotes } : {}),
    ...(nextSideNotices ? { sideNotices: nextSideNotices } : {}),
    ...(nextHydratingSessions ? { hydratingSessions: nextHydratingSessions } : {}),
    ...(nextComposerTexts ? { composerTexts: nextComposerTexts } : {}),
    ...(nextComposerInserts ? { composerInserts: nextComposerInserts } : {}),
    ...(viewingSide ? { sideSessionKey: to } : {}),
    ...(resetSideForMainBranch ? { sideSessionKey: undefined } : {}),
    ...(viewing
      ? {
          draftId: undefined,
          activeSessionFile: to,
          ...(targetThread ? projectThread(targetThread) : {}),
          ...(loadBranch ? { hydratingSessionFile: to } : {})
        }
      : {})
  })
  if (loadBranch) void get().hydrateSession(to, 'branch')
  if (resetSideForMainBranch && get().sideChatOpen) void get().ensureSideChatForActiveMain()
}

type SetState = (
  partial: Partial<AppStore> | ((state: AppStore) => Partial<AppStore>),
  options?: RevisionOptions
) => void
type GetState = () => AppStore

/**
 * Status entries that describe the *process* rather than the conversation.
 *
 * The swarm roster is the worker processes of one Pi process, published over
 * the status channel. When that process stops, the workers stop with it — but
 * the last roster it published would otherwise stay in the thread for the rest
 * of the app's life, and the Swarm page would keep a spinner (and a duration
 * that only grows) for work that is already gone. The mode and goal entries are
 * deliberately not here: they are persisted in the session and are restored
 * from disk, so they outlive the process that published them.
 */
const PROCESS_LIVE_STATUS_KEYS = [SWARM_STATUS_KEY]

function normalizeRevivableThread(thread: SessionThread): SessionThread {
  if (
    (thread.status.phase === 'stopped' || thread.status.phase === 'error') &&
    thread.run.settled &&
    !thread.isStreaming
  ) {
    return {
      ...thread,
      status: { ...thread.status, phase: 'ready', error: undefined },
      transport: 'connected'
    }
  }
  return thread
}

function applyRuntimeStatus(set: SetState, status: RuntimeStatus): void {
  if (status.phase === 'error') {
    set({
      status,
      cwdWait: undefined,
      transport: 'disconnected',
      ...(status.error ? { error: status.error } : {})
    })
    return
  }
  if (status.phase === 'ready' || status.phase === 'starting') {
    // A fresh process means a fresh event channel, whatever happened to
    // the previous one. "starting" is that handoff, not a dropped connection.
    set({ status, transport: 'connected' })
  } else if (status.phase === 'stopped') {
    // The Pi process is gone. That is a lost transport, not proof that
    // the run failed, so the run state is left for the events to settle.
    set({
      status,
      transport: 'disconnected',
      ...(status.error ? { error: status.error } : {})
    })
  } else {
    set({ status })
  }
}

/* ------------------------------------------------------------------ *
 * Event ingestion
 *
 * Pi emits events as fast as the model streams. Redrawing the whole
 * transcript on every delta is what makes a long answer stutter, so the
 * events are folded into the store immediately — the store is the truth —
 * while the paint is held back to one batch per animation frame. The batch
 * window is a frame, not a timer: a slow machine paints less often, but it
 * never paints more often than it can.
 * ------------------------------------------------------------------ */

/**
 * The run/turn context an event belongs to.
 *
 * `agent_start` opens a run and `turn_start` a turn inside it. Both are
 * client-minted ids: Pi's protocol has neither, and a run is not a turn —
 * a run survives a retry, a turn does not.
 */
function runContextOf(
  get: GetState,
  ownerKey?: string
): { sessionKey: string; runId?: string; turnId?: string; attachedRun?: boolean } {
  const state = get()
  return {
    // The store's own conversation key is the stable thread id: the session
    // file once Pi has written one, or the draft id until then. Pi's session
    // id is not used here because it is not the key the sidebar and the
    // per-thread transcript are stored under.
    sessionKey: ownerKey ? threadKey(ownerKey) : viewKeyOf(state),
    runId: state.run.runId,
    turnId: state.run.turnId,
    ...(state.run.attached && !state.run.settled && state.run.phase !== 'idle'
      ? { attachedRun: true }
      : {})
  }
}

/**
 * Write the transcript once per frame.
 *
 * The reducer runs on every event, so the store always holds the current
 * thread; only the *paint* is deferred. Everything else (run phase, queue,
 * retry banner) is written straight through, because those are one-line
 * updates that do not walk the transcript.
 */
function scheduleItems(
  set: SetState,
  get: GetState,
  event: PiEvent,
  ownerKey?: string,
  flushImmediately = false
): void {
  const context = runContextOf(get, ownerKey)
  const key = ownerKey ? threadKey(ownerKey) : viewKeyOf(get())
  if (flushImmediately || typeof requestAnimationFrame !== 'function') {
    drainPending(key)
    set((state) => ({ items: applyEvent(state.items, event, context) }))
    return
  }
  const batch = pending.get(key) ?? { set, events: [] }
  if (!coalescePendingEvent(batch.events, event, context)) {
    batch.events.push({ event, context })
  }
  pending.set(key, batch)
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    if (hiddenFlushTimer === null) {
      hiddenFlushTimer = globalThis.setTimeout(() => {
        hiddenFlushTimer = null
        drainPending()
      }, HIDDEN_EVENT_FLUSH_MS)
    }
    return
  }
  scheduleFlush()
}

/**
 * Fold consecutive replaceable or additive deltas within one pending frame batch:
 * - `message_update` (`text_delta`, `thinking_delta`, `toolcall_delta`) with identical
 *   block `contentIndex` concatenate into one delta record.
 * - `tool_execution_update` replaces any trailing `tool_execution_update` for the
 *   same `toolCallId` (its `partialResult` is already the newest full snapshot).
 * - `bash_execution_update` for the same command concatenates, because the reducer
 *   appends each delta to the command's output: one reducer pass per frame instead
 *   of one per chunk, which matters when a build log streams hundreds of chunks.
 */
function coalescePendingEvent(
  events: { event: PiEvent; context: ReturnType<typeof runContextOf> }[],
  nextEvent: PiEvent,
  nextContext: ReturnType<typeof runContextOf>
): boolean {
  if (events.length === 0) return false
  if (nextEvent.type === 'bash_execution_update') {
    const nextId = typeof nextEvent.id === 'string' ? nextEvent.id : ''
    if (!nextId) return false
    const last = events[events.length - 1]
    if (last.event.type !== 'bash_execution_update') return false
    if (last.event.id !== nextId) return false
    if (
      last.context.sessionKey !== nextContext.sessionKey ||
      last.context.runId !== nextContext.runId ||
      last.context.turnId !== nextContext.turnId
    ) {
      return false
    }
    const previousDelta = typeof last.event.delta === 'string' ? last.event.delta : ''
    const nextDelta = typeof nextEvent.delta === 'string' ? nextEvent.delta : ''
    last.event = { ...nextEvent, delta: previousDelta + nextDelta }
    last.context = nextContext
    return true
  }
  if (nextEvent.type === 'tool_execution_update') {
    const nextToolId = typeof nextEvent.toolCallId === 'string' ? nextEvent.toolCallId : ''
    if (!nextToolId) return false
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const candidate = events[index]
      if (candidate.event.type !== 'tool_execution_update') break
      if (
        candidate.context.sessionKey === nextContext.sessionKey &&
        candidate.context.runId === nextContext.runId &&
        candidate.context.turnId === nextContext.turnId &&
        candidate.event.toolCallId === nextToolId
      ) {
        candidate.event = nextEvent
        candidate.context = nextContext
        return true
      }
    }
    return false
  }
  const last = events[events.length - 1]
  const merged = mergeTextDelta(last.event, last.context, nextEvent, nextContext)
  if (!merged) return false
  last.event = merged
  return true
}

function mergeTextDelta(
  previousEvent: PiEvent,
  previousContext: ReturnType<typeof runContextOf>,
  nextEvent: PiEvent,
  nextContext: ReturnType<typeof runContextOf>
): PiEvent | null {
  if (previousEvent.type !== 'message_update' || nextEvent.type !== 'message_update') return null
  if (
    previousContext.sessionKey !== nextContext.sessionKey ||
    previousContext.runId !== nextContext.runId ||
    previousContext.turnId !== nextContext.turnId
  ) {
    return null
  }
  const previous = previousEvent.assistantMessageEvent as
    | { type?: string; contentIndex?: number; delta?: string }
    | undefined
  const next = nextEvent.assistantMessageEvent as
    | { type?: string; contentIndex?: number; delta?: string }
    | undefined
  if (!previous || !next || previous.type !== next.type) return null
  if (
    previous.type !== 'text_delta' &&
    previous.type !== 'thinking_delta' &&
    previous.type !== 'toolcall_delta'
  ) {
    return null
  }
  // Without a content index there is no proof the two deltas belong to the
  // same block, so leave them separate rather than risk merging two blocks.
  if (previous.contentIndex === undefined || next.contentIndex === undefined) return null
  if (previous.contentIndex !== next.contentIndex) return null
  const useLatestSnapshot = next.type === 'thinking_delta'
  return {
    ...(useLatestSnapshot ? nextEvent : previousEvent),
    assistantMessageEvent: {
      ...(useLatestSnapshot ? next : previous),
      delta: (previous.delta ?? '') + (next.delta ?? '')
    }
  }
}

/** Reducers waiting for the next frame. */
const pending = new Map<string, {
  set: SetState
  events: { event: PiEvent; context: ReturnType<typeof runContextOf> }[]
}>()
/** Monotonic tool starts live at the event boundary, keeping the thread reducer deterministic. */
const toolStarts = new Map<string, Map<string, number>>()
let flushHandle: number | null = null
let hiddenFlushTimer: ReturnType<typeof setTimeout> | null = null

function rememberToolStart(sessionKey: string, toolCallId: string): void {
  const starts = toolStarts.get(sessionKey) ?? new Map<string, number>()
  if (!starts.has(toolCallId)) starts.set(toolCallId, monotonicNow())
  toolStarts.set(sessionKey, starts)
}

function migrateToolStarts(from: string, to: string): void {
  const source = toolStarts.get(from)
  if (!source) return
  const target = toolStarts.get(to) ?? new Map<string, number>()
  for (const [toolCallId, startedAt] of source) {
    if (!target.has(toolCallId)) target.set(toolCallId, startedAt)
  }
  toolStarts.set(to, target)
  toolStarts.delete(from)
}

function takeToolStart(sessionKey: string, toolCallId: string): number | undefined {
  const starts = toolStarts.get(sessionKey)
  if (!starts) return undefined
  const startedAt = starts.get(toolCallId)
  starts.delete(toolCallId)
  if (starts.size === 0) toolStarts.delete(sessionKey)
  return startedAt
}

/** Apply queued frame batches (or just `onlyKey`'s batch when scoped to one session). */
function drainPending(onlyKey?: string): void {
  let entries: [string, { set: SetState; events: { event: PiEvent; context: ReturnType<typeof runContextOf> }[] }][]
  if (onlyKey !== undefined) {
    const resolvedOnly = threadKey(onlyKey)
    const direct = pending.get(onlyKey)
    const canonical = resolvedOnly !== onlyKey ? pending.get(resolvedOnly) : undefined
    if (!direct && !canonical) return
    entries = []
    if (direct) {
      pending.delete(onlyKey)
      entries.push([resolvedOnly || onlyKey, direct])
    }
    if (canonical) {
      pending.delete(resolvedOnly)
      entries.push([resolvedOnly, canonical])
    }
  } else {
    if (pending.size === 0) {
      if (hiddenFlushTimer !== null) {
        clearTimeout(hiddenFlushTimer)
        hiddenFlushTimer = null
      }
      if (flushHandle !== null) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(flushHandle)
        flushHandle = null
      }
      return
    }
    entries = [...pending.entries()]
    pending.clear()
  }

  if (pending.size === 0) {
    if (hiddenFlushTimer !== null) {
      clearTimeout(hiddenFlushTimer)
      hiddenFlushTimer = null
    }
    if (flushHandle !== null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(flushHandle)
      flushHandle = null
    }
  }

  rawStoreSetState((state) => {
    const currentViewKey = viewKeyOf(state)
    const currentViewCanonical = currentViewKey ? threadKey(currentViewKey) : ''
    const currentSideCanonical = state.sideSessionKey ? threadKey(state.sideSessionKey) : ''
    let nextThreads: Record<string, SessionThread> | undefined
    let activeItemsPatch: { items: ThreadItem[] } | undefined
    let toolChangedHint: boolean | undefined
    let toolProgressChangedHint: boolean | undefined
    let sideToolChangedHint: boolean | undefined

    for (const [rawKey, batch] of entries) {
      if (batch.events.length === 0) continue
      const key = rawKey ? threadKey(rawKey) : ''
      const base = (nextThreads ? nextThreads[key] : undefined) ?? state.threads[key]
      if (key && !base && deletedSessionKeys.has(key)) continue
      // Match `bindSet`: an uninitialized background thread belongs to its own
      // runtime's folder, never the active view's workspace.
      const thread = base ?? emptyThread()
      const nextItems = applyEventBatch(thread.items, batch.events)
      if (nextItems === thread.items) continue
      const nextThread = threadFromPatch(thread, { items: nextItems })

      if (!nextThreads) {
        nextThreads = { ...state.threads }
      }
      if (key) {
        nextThreads[key] = nextThread
      }

      if (!key || key === currentViewKey || (currentViewCanonical && key === currentViewCanonical)) {
        activeItemsPatch = { items: nextItems }
        toolChangedHint = hasToolItemChange(state.items, nextItems)
        toolProgressChangedHint = toolChangedHint || hasToolProgressChange(state.items, nextItems)
      }
      if (currentSideCanonical && key === currentSideCanonical) {
        sideToolChangedHint = hasToolItemChange(
          state.threads[currentSideCanonical]?.items ?? [],
          nextItems
        )
      }
    }

    if (!nextThreads && !activeItemsPatch) return state

    return withRevisions(
      state,
      {
        ...(activeItemsPatch ?? {}),
        ...(nextThreads ? { threads: nextThreads } : {})
      },
      { toolChangedHint, toolProgressChangedHint, sideToolChangedHint }
    )
  })
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden' && pending.size > 0) drainPending()
  })
}

function forgetDeletedThread(file: string): void {
  const keys = new Set([file, ...clearThreadAliasesForTarget(file)])
  for (const key of keys) {
    deletedSessionKeys.add(key)
  }
  if (deletedSessionKeys.size > 500) {
    const toPrune = [...deletedSessionKeys].slice(0, 100)
    for (const k of toPrune) deletedSessionKeys.delete(k)
  }
  if (scheduledPrewarmKey && keys.has(scheduledPrewarmKey)) cancelScheduledPrewarm()
  if (scheduledSidePrewarmKey && keys.has(scheduledSidePrewarmKey)) cancelScheduledSidePrewarm()
  for (const key of keys) {
    refreshStateRequests.delete(key)
    retryArmed.delete(key)
    prewarmOnlyRuntimes.delete(key)
    pendingModelSelections.delete(key)
    pendingThinkingSelections.delete(key)
    agentSettingSelectionsInFlight.delete(key)
    clearStagedSideTurnRefs(key)
    queuedPromptDrafts.delete(key)
    toolStarts.delete(key)
    pending.delete(key)
    liveStatsAt.delete(key)
    liveStatsEpoch.delete(key)
    liveStatsInFlight.delete(key)
    forgetSessionLru(key)
    clearScrollMemory(key)
    clearViewState(key)
    forgetSessionTiming(key)
    forgetRunStart(key)
    resetStreamState(key)
    try {
      cachedDraftStorage()?.removeItem(`pi-desktop.session-tree.collapsed:${key}`)
    } catch {
      /* ignore disabled storage */
    }
    for (const attempt of modelRestoreAttempts) {
      if (attempt.startsWith(`${key}:`)) modelRestoreAttempts.delete(attempt)
    }
  }
  if (pending.size === 0) {
    if (hiddenFlushTimer !== null) {
      clearTimeout(hiddenFlushTimer)
      hiddenFlushTimer = null
    }
    if (flushHandle !== null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(flushHandle)
      flushHandle = null
    }
  }
}

function scheduleFlush(): void {
  if (flushHandle !== null) return
  let completed = false
  const handle = requestAnimationFrame(() => {
    completed = true
    flushHandle = null
    drainPending()
  })
  if (!completed) flushHandle = handle
}

/**
 * The tools whose completion can change the working tree.
 *
 * `edit` and `write` are Pi's own file writers; `bash` can move anything, so
 * it counts too — a `git checkout` or a generator run through the shell shows
 * up in the review list exactly like an edit does. A read or a search cannot,
 * and asking git after each of those would be a process per keystroke.
 */
function touchesWorkingTree(toolName: unknown): boolean {
  if (typeof toolName !== 'string') return false
  return (
    toolName === 'edit' ||
    toolName === 'write' ||
    toolName === 'bash' ||
    toolName === 'powershell' ||
    toolName === 'generate_image'
  )
}

/**
 * Whether a git read is worth doing for the event that just arrived.
 *
 * `refreshGit` always reads the *active* project, so a run in a background
 * conversation must not trigger it when that conversation lives in another
 * folder — the list would be read for the wrong tree and look like it changed.
 * A run in another conversation of the same folder is fine: the tree is the
 * same tree.
 */
function gitBelongsToView(
  get: GetState,
  realGet: GetState | undefined,
  owner: string | undefined
): boolean {
  if (!realGet || !owner) return true
  const view = viewKeyOf(realGet())
  if (view === owner) return true
  const runningCwd = get().status?.cwd
  const activeCwd = realGet().workspace?.path
  if (!runningCwd || !activeCwd) return false
  return samePath(runningCwd, activeCwd)
}

/**
 * The phase to show once a lower-priority event stops being the reason.
 *
 * A tool ending, a retry finishing or a prompt being handed over must not
 * stomp on a state that outranks it — an agent blocked on a dialog is still
 * blocked while a sibling tool reports its result.
 */
function phaseFor(state: AppStore, next: RunPhase): RunPhase {
  if (state.run.phase === 'aborting') return 'aborting'
  if (state.uiRequest) return 'waiting_approval'
  return next
}

function finishModelTiming(
  set: SetState,
  get: GetState,
  owner?: string,
  messageTimestamp?: number
): void {
  const run = get().run
  if (run.modelTurnStartedAt === undefined) return
  const timingKey = owner ? threadKey(owner) : viewKeyOf(get())
  const turnId = run.turnId ?? run.runId
  recordModelDuration(
    timingKey,
    turnId,
    Math.max(0, monotonicNow() - run.modelTurnStartedAt),
    messageTimestamp
  )
  set((state) => ({ run: { ...state.run, modelTurnStartedAt: undefined } }))
}

/**
 * End the generation window of the answer that just finished.
 *
 * `text_end`, `done` and `message_end` can all close one answer; only the
 * first of them has a start to charge, so the later ones add nothing.
 */
function closeGenerationWindow(set: SetState): void {
  const at = monotonicNow()
  set((state) => {
    const started = state.run.messageGenerationStartedAt
    return {
      run: {
        ...state.run,
        lastTokenAt: Date.now(),
        messageGenerationStartedAt: undefined,
        ...(started === undefined
          ? {}
          : { generationMs: (state.run.generationMs ?? 0) + Math.max(0, at - started) })
      }
    }
  })
}

function recordActiveRoundDuration(
  timingKey: string,
  items: readonly ThreadItem[],
  durationMs: number
): void {
  let userOrdinal = 0
  let roundOrdinal = 0
  let starter:
    | { kind: 'user'; timestamp: number; ordinal: number }
    | { kind: 'roundBreak'; timestamp: number; ordinal: number }
    | undefined
  for (const item of items) {
    if (item.kind === 'user') {
      starter = { kind: 'user', timestamp: item.timestamp, ordinal: userOrdinal }
      userOrdinal += 1
    } else if (item.kind === 'roundBreak') {
      starter = { kind: 'roundBreak', timestamp: item.timestamp, ordinal: roundOrdinal }
      roundOrdinal += 1
    }
  }
  if (starter?.kind === 'user') {
    recordRunDuration(timingKey, starter.timestamp, durationMs, starter.ordinal)
  } else if (starter?.kind === 'roundBreak') {
    recordRoundDuration(timingKey, starter.timestamp, durationMs, starter.ordinal)
  }
}

function handleEvent(
  set: SetState,
  get: GetState,
  event: PiEvent,
  realGet?: GetState,
  owner?: string,
  realSet?: SetState
): void {
  // A settle is a notification about a run, not permission for the next event
  // to be ignored. If Pi (or a runtime being replaced) keeps producing live
  // activity after that notification, the work is still running: reopen the
  // run before the event is projected so the status, the stop control and the
  // sidebar spinner follow the events rather than a stale settle.
  const lateActivity = liveRunActivityOf(event)
  if (lateActivity && get().run.settled) {
    // The start belongs to the conversation, not to this document: a reload
    // that reattaches to a live run reads the wall clock the previous document
    // wrote (Pi kept working through it), and a run this window never timed
    // gets no clock rather than one that begins at the revival.
    const clockKey = threadKey(owner ?? viewKeyOf(get()) ?? '')
    set((state) => {
      const revived = reviveSettledRun(state.run, lateActivity)
      return revived
        ? { run: withRememberedRunStart(revived, clockKey), isStreaming: true, notice: undefined }
        : {}
    })
    // A revival is the run going on, so its start is on record again: the
    // settle that just cancelled the clock described work that was not over.
    const revivedStart = get().run.startedAt
    if (revivedStart !== undefined) rememberRunStart(clockKey, revivedStart)
  }
  switch (event.type) {
    case 'agent_start': {
      // Queued records still belong to the message that just ended. Applying
      // them before the identity reset below is what keeps a `message_end`
      // from being re-stamped with the next turn's message id.
      const sessionKey = runContextOf(get, owner).sessionKey
      const canonicalKey = sessionKey || (owner ? threadKey(owner) : '')
      drainPending(canonicalKey || undefined)
      beginStream(sessionKey)
      const topState = realGet ? realGet() : get()
      const isSide = isSideKeyInState(canonicalKey, topState)
      // A new run supersedes whatever the last one left behind, including the
      // persisted copy the sidebar falls back to after a restart.
      if (isSide) {
        if (realSet && canonicalKey && canonicalKey in topState.sideNotices) {
          realSet((state) => {
            if (!(canonicalKey in state.sideNotices)) return state
            const nextSideNotices = { ...state.sideNotices }
            delete nextSideNotices[canonicalKey]
            return { sideNotices: nextSideNotices }
          })
        }
      } else {
        get().forgetSessionNotice(canonicalKey)
      }
      // A live-stats read issued before this run describes the session as it
      // was; the next answer's read must not be throttled by it. The snapshot
      // itself stays: `get_session_stats` totals are cumulative for the file, so
      // the last good reading is the line's floor. Clearing it here made the
      // total fall back to the visible transcript for the first seconds of every
      // run, and a conversation with history off the visible branch (edited
      // prompts, a bounded tail) visibly lost tens of millions of tokens until
      // the next read answered.
      setBoundedMap(liveStatsEpoch, sessionKey, (liveStatsEpoch.get(sessionKey) ?? 0) + 1)
      liveStatsAt.delete(sessionKey)
      // One run per prompt. A follow-up prompt that arrives while a run is
      // active does not open a second one: Pi folds it into the current run.
      // A run this window met in flight (`attached`: Pi kept working through a
      // renderer reload) is that same run: it must keep its id-less reading
      // and whatever clock the reload restored, instead of being re-minted
      // here with a start that begins at the continuation.
      const startedAt = Date.now()
      const startedMonotonicAt = monotonicNow()
      const before = get().run
      const mintsRun = (!before.runId && !before.attached) ||
        before.phase === 'idle' || before.settled
      set((state) => ({
        isStreaming: true,
        error: undefined,
        cwdWait: undefined,
        // The last good `get_session_stats` reading stays on screen. Pi's
        // totals only grow for this session file, so the snapshot is a floor,
        // not stale news; dropping it here let the line fall back to the
        // transcript until the first new read, which is how a 40M-token
        // conversation showed 30M the moment its next prompt started.
        retry: undefined,
        // A new run supersedes whatever the last one left behind: the row is
        // working again, so there is nothing left to notice.
        notice: undefined,
        run: (!state.run.runId && !state.run.attached) || state.run.phase === 'idle' || state.run.settled
          ? {
              phase: phaseFor(state, 'working'),
              runId: nextId('run'),
              turns: 0,
              roundTurns: 0,
              startedAt,
              startedMonotonicAt,
              generationMs: 0,
              settled: false,
              hadError: false
            }
          : {
              ...state.run,
              phase: phaseFor(state, 'working'),
              settled: false
            }
      }))
      if (mintsRun) rememberRunStart(threadKey(canonicalKey), startedAt)
      break
    }
    case 'turn_start': {
      const sessionKey = runContextOf(get, owner).sessionKey
      drainPending(sessionKey || (owner ? threadKey(owner) : undefined))
      beginStream(sessionKey)
      const modelTurnStartedAt = monotonicNow()
      set((state) => ({
        isStreaming: true,
        retry: undefined,
        run: state.run.runId || state.run.attached
          ? {
              ...state.run,
              turnId: nextId('turn'),
              turns: state.run.turns + 1,
              roundTurns: (state.run.roundTurns ?? state.run.turns) + 1,
              modelTurnStartedAt,
              firstTokenAt: undefined,
              phase: phaseFor(state, 'working'),
              settled: false
            }
          : { ...state.run, phase: phaseFor(state, 'working'), settled: false }
      }))
      break
    }
    case 'agent_end':
      // `agent_end` is not the end of the work: Pi may retry, compact or
      // continue on its own. The run stays open until it settles.
      set((state) => ({ isStreaming: true, run: { ...state.run, settled: false } }))
      break
    case 'entry_appended': {
      const entry = (event as {
        entry?: { type?: unknown; customType?: unknown }
      }).entry
      if (entry?.type === 'custom_message' && entry.customType === GOAL_CONTINUE_CUSTOM_TYPE) {
        const key = viewKeyOf(get())
        const timingKey = owner ? threadKey(owner) : key
        drainPending(timingKey || undefined)
        const state = get()
        const durationMs =
          state.run.startedMonotonicAt !== undefined
            ? Math.max(0, monotonicNow() - state.run.startedMonotonicAt)
            : state.run.startedAt !== undefined
              ? Math.max(0, Date.now() - state.run.startedAt)
              : undefined
        if (durationMs !== undefined) {
          recordActiveRoundDuration(timingKey, state.items, durationMs)
        }
        const now = Date.now()
        const monotonic = monotonicNow()
        set((current) => ({
          run: {
            ...current.run,
            startedAt: now,
            startedMonotonicAt: monotonic,
            roundTurns: 0,
            modelTurnStartedAt: undefined,
            firstTokenAt: undefined,
            phase: phaseFor(current, 'working'),
            settled: false
          }
        }))
        // The round's own clock, and the one a reload would come back to.
        rememberRunStart(threadKey(timingKey), now)
        scheduleItems(set, get, event, owner, true)
      } else if (entry?.type === 'custom' && entry.customType === SIDE_CHAT_TURN_META_ENTRY_TYPE) {
        scheduleItems(set, get, event, owner, true)
      }
      break
    }
    case 'agent_settled': {
      // The one authoritative "the runtime is done" signal.
      const aborted = Boolean(event.aborted)
      // The supervisor mints this when the process died before it could write
      // its own settle. The user did not stop that run, so it failed.
      const crashed = Boolean(event.crashed)
      const settledKey = owner ? threadKey(owner) : ''
      const contextSessionKey = runContextOf(get, owner).sessionKey
      // Anything still waiting for a frame is applied first: the final
      // state has to be the state the events actually produced.
      drainPending(settledKey || contextSessionKey || undefined)
      finishStream(contextSessionKey)
      const state = get()
      const durationMs =
        state.run.startedMonotonicAt !== undefined
          ? Math.max(0, monotonicNow() - state.run.startedMonotonicAt)
          : state.run.startedAt !== undefined
            ? Math.max(0, Date.now() - state.run.startedAt)
            : undefined
      const timingKey = owner ? threadKey(owner) : viewKeyOf(state)
      toolStarts.delete(timingKey)
      // Pi's process persists a sample the moment it sends one; the client's
      // fallback lives only in the run, so the settle is the last moment it
      // can be kept. Its reading describes the provider request, not the
      // run's outcome, so an aborted run's sample is still a real latency.
      if (state.run.ttftSource === 'renderer' && state.run.ttftMs !== undefined && state.run.runId) {
        recordTtftDuration(timingKey, state.run.runId, state.run.ttftMs)
      }
      // Model durations are recorded only when the assistant message ends.
      // Settling without that event means the response was interrupted or
      // incomplete, so its wait time must not become a model-time sample.
      // Pi's own `agent_settled` carries only `aborted`; a failure is visible on
      // the last assistant message of the settling run or recorded via mid-turn
      // extension/retry errors. Scope to the settling run so a prior failed turn
      // cannot poison a later normal settle that produced no assistant item.
      let lastAssistant: AssistantItem | undefined
      const settlingRunId = state.run.runId
      for (let index = state.items.length - 1; index >= 0; index -= 1) {
        const item = state.items[index]
        if (settlingRunId !== undefined) {
          if (item.kind === 'assistant' && item.runId === settlingRunId) {
            lastAssistant = item
            break
          }
        } else {
          if (item.kind === 'user' && !item.steering) break
          if (item.kind === 'assistant') {
            lastAssistant = item
            break
          }
        }
      }
      const failed =
        crashed ||
        (!aborted &&
          (Boolean(state.run.hadError) ||
            (lastAssistant?.kind === 'assistant' && lastAssistant.stopReason === 'error')))
      // The transcript the settle leaves behind, decided before anything is
      // recorded on it: a crash takes the steering queue with it, while an
      // aborted or failed run keeps it for the next run to deliver, and the
      // timing below is keyed by what the reader will still see after
      // reopening — the prompt of the round, never an interjection.
      // A run can end without ever echoing its opening prompt.
      const items = clearOpeningPrompt(state.items)
      const settledItems = crashed
        ? dropUndeliveredSteers(markAborted(items, { interrupted: true }))
        : aborted
          ? markAborted(items)
          : items
      const recentUsers = [...settledItems]
        .reverse()
        .filter((item): item is UserItem => item.kind === 'user' && !item.steering)
      const runUser = recentUsers.find((item) => item.runId === state.run.runId) ?? recentUsers[0]
      const runUserIndex = runUser ? settledItems.indexOf(runUser) : -1
      // A round is counted the way `buildTurns` counts it: an interjection is
      // folded into the turn it interrupted, so it is not an ordinal of its own.
      const runUserOrdinal = runUserIndex < 0
        ? undefined
        : settledItems.slice(0, runUserIndex).reduce(
          (count, item) => count + Number(item.kind === 'user' && !item.steering),
          0
        )
      if (!aborted && !failed) {
        if (durationMs !== undefined) {
          recordActiveRoundDuration(timingKey, settledItems, durationMs)
        }
        if (runUser) {
          // The summed windows of the answers in this turn. A tool gap between
          // them is not generation time and must not slow the restored TPS.
          // The run is part of the key: a Goal Mode turn settles once per
          // round, and each round's window has to add to the prompt's, not
          // lose to the first one. The tokens this run produced are stored
          // beside its window, so a turn that also holds answers from a run
          // that never settled is read pair by pair, never as one lump.
          const generatedMs = state.run.generationMs ?? 0
          // A run this renderer met mid-flight (`attached`, no id) has a
          // window that began after its work did: writing it beside the turn
          // would divide the turn's tokens by a clock that missed most of them.
          // Its reading stays Pi's own per-answer durations.
          if (generatedMs > 0 && state.run.runId !== undefined) {
            const runOutput = state.run.runId !== undefined && runUserIndex >= 0
              ? runOutputSince(settledItems, runUserIndex, state.run.runId)
              : 0
            recordGenerationWindow(
              timingKey,
              runUser.timestamp,
              generatedMs,
              runOutput,
              runUserOrdinal,
              state.run.runId
            )
          }
        }
      }
      // A mark means "there is something in this conversation the reader has
      // not looked at": a failure outranks an answer, and an answer that
      // finished while the reader was elsewhere (or while reading a desk page)
      // is unread. A conversation the reader is watching speaks for itself.
      const topState = realGet ? realGet() : get()
      const isSide = isSideKeyInState(settledKey || contextSessionKey, topState)
      const currentViewKey = viewKeyOf(topState)
      const activeSideCanonical = topState.sideSessionKey ? threadKey(topState.sideSessionKey) : ''
      const viewed = isSide
        ? Boolean(
            topState.sideChatOpen &&
              topState.deskPage === null &&
              settledKey &&
              activeSideCanonical &&
              settledKey === activeSideCanonical
          )
        : settledKey
          ? settledKey === (currentViewKey ? threadKey(currentViewKey) : '') && topState.deskPage === null
          : true
      const notice: SessionNotice | undefined = viewed
        ? undefined
        : failed
          ? 'error'
          : aborted
            ? undefined
            : 'unread'
      clearThreadExtensionUiMeta(state)
      set({
        isStreaming: false,
        cwdWait: undefined,
        // A steering bubble survives a settle: Pi keeps its steering queue for
        // the next run (a stop empties it and clears the bubble on its own),
        // and only a crash makes the words unreachable.
        items: settledItems,
        run: {
          ...state.run,
          phase: 'idle',
          compaction: undefined,
          messageGenerationStartedAt: undefined,
          modelTurnStartedAt: undefined,
          settled: true,
          hadError: undefined,
          outcome: aborted ? 'aborted' : failed ? 'failed' : 'completed',
          durationMs
        },
        retry: undefined,
        notice,
        ...(event.runtimeStopped ? { status: { ...state.status, phase: 'ready' as const }, transport: 'connected' as const } : {}),
        // Pi resolves a dialog on its own when its timeout expires. The
        // client is not told, so the dialog queue is cleared when the agent moves on.
        uiRequests: [],
        uiRequest: state.uiRequest ? undefined : state.uiRequest
      })
      // The run ended with its start: a later run must not inherit this clock,
      // and a reload after a stale settle re-records the start if the run
      // revives (see the live-activity revival above).
      forgetRunStart(threadKey(contextSessionKey || settledKey || viewKeyOf(state)))
      if (isSide) {
        if (realSet && settledKey) {
          realSet((current) => {
            if (notice) {
              if (current.sideNotices[settledKey] === notice) return current
              return { sideNotices: { ...current.sideNotices, [settledKey]: notice } }
            }
            if (!(settledKey in current.sideNotices)) return current
            const nextSideNotices = { ...current.sideNotices }
            delete nextSideNotices[settledKey]
            return { sideNotices: nextSideNotices }
          })
        }
      } else {
        // The mark has to outlive this thread: a scheduled or background run is
        // often read after the app has been restarted.
        if (notice) get().rememberSessionNotice(settledKey, notice)
      }
      // A crashed run has no live process to read state from, and the reason
      // it stopped is the only thing the reader can still act on.
      if (crashed) {
        // The process died with its queue: nothing it held will be delivered,
        // so neither the card nor a later recall may keep counting on it.
        if (settledKey) clearClientFollowUps(settledKey)
        set((current) => ({
          queue: { steering: [], followUp: [] },
          items: applyEvent(current.items, {
            type: 'client_notice',
            level: 'error',
            text: 'Pi stopped before the run finished'
          })
        }))
      }
      // A finish in another Main conversation is easy to miss while the reader
      // is watching this one. Side Chat settles never pop Main completion toasts.
      if (!isSide && !viewed && settledKey && !aborted) {
        // Tests and non-DOM hosts have no focus concept; treat them as focused.
        const focused =
          typeof document === 'undefined' || typeof document.hasFocus !== 'function'
            ? true
            : document.hasFocus()
        if (focused) {
          const store = (realGet ?? get)()
          const language = store.settings.language ?? 'en'
          const title =
            activeConversationTitle(topState.sessions, topState.threads, settledKey) ||
            translate('A background conversation', language)
          const template = translate(failed ? '{title} failed' : '{title} finished', language)
          store.showToast(
            template.replace('{title}', () => title),
            failed ? 'error' : 'info',
            settledKey
          )
        }
      }
      if (realGet && realSet) {
        const current = realGet()
        const threads = enforceSessionLru(current.threads, protectedSessionKeys(current))
        if (threads !== current.threads) realSet({ threads })
      }
      const key = settledKey || viewKeyOf(get())
      if (!event.runtimeStopped && !crashed) {
        const currentThread = get()
        void get().refreshState(key, {
          includeCatalog: currentThread.models.length === 0 || currentThread.thinkingLevels.length === 0
        })
      }
      if (!isSide) {
        // The turn changed one conversation, and it says which: the list is
        // answered from the one main already holds instead of walked again.
        void get().refreshSessions({ incremental: true, changed: settledKey ? [settledKey] : [] })
        // Only a run whose tools wrote to the tree invalidates what the branch
        // chip and the review panel show: a turn that only talked changes no
        // file, and reading git for it is a process for nothing. A write is
        // refreshed here (the per-edit read may have been debounced away or be
        // too old), and a reading moments old answers the second request.
        const touchedKey = settledKey || contextSessionKey || threadKey(viewKeyOf(get()) ?? '')
        const treeTouched = workingTreeTouched.delete(touchedKey)
        // A pull request is not changed by an edit on disk. The reading is
        // news only for a run whose shell tools said `gh pr …` or pushed, and
        // that is what the settle pays a `gh` process for — the window focus and
        // the chip's freshness window cover one changed somewhere else.
        const pullRequestChanged = pullRequestNews.delete(touchedKey)
        if (gitBelongsToView(get, realGet, owner)) {
          if (treeTouched) void get().refreshGit({ counts: false })
          if (pullRequestChanged) {
            // The read is forced because the turn is the news — a fresh window
            // would answer with the reading taken before the pull request
            // changed.
            void get().refreshPullRequest({ maxAgeMs: 0 })
            // The sidebar's row for this conversation may now show a different
            // pull request (a new one, a merge, a new commit on the branch). The
            // folder is the conversation's own, not the project on screen.
            const settledThread = realGet ? realGet() : get()
            const settledCwd =
              settledThread.threads[touchedKey]?.status.cwd ||
              sessionByFile(settledThread.sessions, touchedKey)?.cwd
            if (settledCwd) void get().refreshSessionPullRequests([settledCwd], { maxAgeMs: 0 })
          }
        }
        if (pullRequestChanged) {
          // A created pull request's page can change on its own (a merge made
          // elsewhere, a close), and this run may have been the one that changed
          // it; read the pages the conversation created at the same moment the
          // folder's reading is forced. The set is the conversation's own
          // creations, normally one page.
          const createdUrls = (realGet ? realGet() : get()).createdPullRequests[touchedKey]
            ?.map((entry) => entry.url)
            .filter((url): url is string => Boolean(url)) ?? []
          if (createdUrls.length > 0) void get().refreshCreatedPullRequests(createdUrls, { maxAgeMs: 0 })
        }
        // The prompt of this turn is a new branch point. Refreshing here as
        // well as on `message_start` covers the case where Pi had not recorded
        // the message yet when the event arrived.
        if (!event.runtimeStopped && !crashed) void get().refreshForkTargets(key)
        // The turn is over and its conversation is the one on screen, so the
        // box below is about to be typed into. The guess is a throwaway model
        // call reading the session it just settled; the store shows it only on
        // an untouched box (see `visiblePromptPrediction`).
        if (
          viewed &&
          settledKey &&
          !settledKey.startsWith('draft:') &&
          !aborted &&
          !crashed &&
          !event.runtimeStopped &&
          (realGet ?? get)().settings.promptPrediction === true
        ) {
          void (realGet ?? get)().requestPromptPrediction(settledKey)
        }
        // A project the user asked for while the agent was working is opened
        // now that nothing is running in the current one.
        const view = realGet ? viewKeyOf(realGet()) : owner
        if (pendingProjectPath !== undefined && (!owner || owner === view)) {
          const target = pendingProjectPath
          pendingProjectPath = undefined
          set({ pendingProject: undefined })
          void (realGet ?? get)().switchProject(target)
        }
      }
      break
    }
    case 'session_info_changed': {
      const name = typeof event.name === 'string' ? event.name : undefined
      set((state) => ({
        piState: state.piState ? { ...state.piState, sessionName: name } : state.piState
      }))
      // Pi can publish a name from a `set_session_name` that did not go
      // through `supervisor.rename` (a scheduled task, `/name` in a draft).
      // The JSONL carries the new `session_info`, so re-read the rows too.
      if (!isSideKeyInState(owner || viewKeyOf(get()), realGet ? realGet() : get())) {
        const key = threadKey(owner || viewKeyOf(get()))
        void get().refreshSessions(
          key && !key.startsWith('draft:') ? { incremental: true, changed: [key] } : undefined
        )
      }
      break
    }
    case 'thinking_level_changed': {
      const level = typeof event.level === 'string' ? event.level : undefined
      set((state) => ({
        piState: state.piState ? { ...state.piState, thinkingLevel: level } : state.piState
      }))
      break
    }
    case 'queue_update': {
      const followUp = Array.isArray(event.followUp) ? (event.followUp as string[]) : []
      const queueKey = owner ? threadKey(owner) : viewKeyOf(get())
      // An entry this side saw in Pi's queue and no longer sees was delivered;
      // its claim ends there, so the same words arriving from another writer
      // later are not mistaken for the reader's waiting prompt.
      releaseDeliveredFollowUps(queueKey, followUp)
      // A slash command reaches the queue as Pi expanded it, not as typed;
      // its claim follows the text Pi actually holds.
      claimExpandedFollowUps(queueKey, followUp)
      // Pi's queue also holds messages other writers inject into it with
      // `pi.sendUserMessage(…, { deliverAs: 'followUp' })` — an extension's
      // delegate report, for example. The card above the composer is the
      // reader's own parking place, so only what this client queued is listed;
      // the rest stays in Pi's queue untouched for the agent to read.
      const owned = pickClientFollowUps(queueKey, followUp, (text) => text)
      set({
        queue: {
          steering: Array.isArray(event.steering) ? (event.steering as string[]) : [],
          followUp: owned
        }
      })
      break
    }
    case 'auto_retry_start': {
      // Only Pi's next run/turn event ends the wait; the countdown cannot
      // tell us whether a request has actually started.
      const delayMs = Math.max(0, Number(event.delayMs ?? 0))
      set((state) => ({
        isStreaming: true,
        // A provider retry is no longer an active model response. If the
        // failed attempt omitted its completion event, freeze rather than
        // counting the retry backoff as model time.
        run: {
          ...state.run,
          phase: phaseFor(state, 'retrying'),
          modelTurnStartedAt: undefined,
          firstTokenAt: undefined,
          settled: false
        },
        retry: {
          attempt: Number(event.attempt ?? 1),
          maxAttempts: Number(event.maxAttempts ?? 0),
          delayMs,
          retryAt: Date.now() + delayMs,
          errorMessage: typeof event.errorMessage === 'string' ? event.errorMessage : undefined
        }
      }))
      break
    }
    case 'auto_retry_end': {
      scheduleItems(set, get, event, owner)
      const retryFailed =
        !event.success && String(event.finalError ?? '') !== 'Retry cancelled'
      set((state) => ({
        retry: undefined,
        run: {
          ...state.run,
          phase: phaseFor(state, 'working'),
          settled: false,
          ...(retryFailed ? { hadError: true } : {})
        }
      }))
      break
    }
    case 'message_start': {
      const role = (event as { message?: { role?: string } }).message?.role
      if (role === 'assistant') {
        // A fresh answer starts its own generation window; a start left open
        // by an interrupted one must not swallow the new answer's time.
        set((state) => ({
          items: clearOpeningPrompt(state.items),
          run: {
            ...state.run,
            // An answer that starts without a prompt echo is still the run's
            // own work: the transcript can treat the turn as live now.
            awaitingPrompt: undefined,
            messageGenerationBaseMs: state.run.generationMs ?? 0,
            messageGenerationStartedAt: undefined
          }
        }))
      }
      if (role === 'user') {
        const startedAt = Date.now()
        const startedMonotonicAt = monotonicNow()
        pinScrollToBottom(owner ? threadKey(owner) : viewKeyOf(get()))
        // Whether this prompt joins the run already on screen: the same rule the
        // reducer uses to mark it `steering` — the run has already put an item in
        // the transcript, so this message is an interjection rather than the
        // prompt that started the run. A run adopted after reload (`attached`)
        // carries no `runId` of its own, so an echoed user prompt on that open
        // run is an interjection into the already-running turn as well.
        const before = get().run
        const liveRunId = before.runId
        const steerIntoRun =
          (Boolean(before.attached) && !before.settled && before.phase !== 'idle' && get().items.length > 0) ||
          (Boolean(liveRunId) &&
            get().items.some((item) => (item as { runId?: string }).runId === liveRunId))
        // A run this window met in flight is not a prompt opening its own run:
        // Pi echoed a steer into it, and a second id and clock would restart
        // the reading of work that was already under way.
        const mintsRun = (!before.runId && !before.attached) ||
          before.phase === 'idle' || before.settled
        set((state) => ({
          // `stats` deliberately stays: the prompt starts a run before
          // `agent_start` sometimes, and the last Pi reading is still this
          // session's cumulative total. The next answer's read updates it.
          // The prompt is in the conversation: whatever the folder queue said
          // about it is history. A clear event that never arrives (a queue entry
          // dropped while this thread was off screen) must not leave the row
          // saying it is still waiting on another conversation.
          cwdWait: undefined,
          submitSeq: (state.submitSeq ?? 0) + 1,
          run:
            (!state.run.runId && !state.run.attached) || state.run.phase === 'idle' || state.run.settled
              ? // A prompt that started a run before the client saw `agent_start`
                // still needs one, or the items would belong to no run.
                {
                  phase: 'working',
                  runId: nextId('run'),
                  turns: 0,
                  roundTurns: 0,
                  startedAt,
                  startedMonotonicAt,
                  generationMs: 0,
                  settled: false
                }
              : {
                  // A prompt that arrives on a run already producing something is
                  // an interjection: Pi hands it to the working agent, so it
                  // continues this round — the generation window keeps
                  // accumulating instead of restarting for it. The settle records
                  // that window under the round's own prompt, which is the anchor
                  // the reopened transcript looks up. (A new prompt starts a new
                  // run, handled by the branch above.)
                  ...state.run,
                  // Pi echoed the prompt: the run now has a turn of its own.
                  awaitingPrompt: undefined,
                  ...(steerIntoRun
                    ? {}
                    : {
                        // A second prompt inside one run (a follow-up delivered
                        // before the settle) measures its own window.
                        generationMs: 0,
                        messageGenerationBaseMs: 0
                      }),
                  messageGenerationStartedAt: undefined
                }
        }))
        if (mintsRun) rememberRunStart(threadKey(owner ?? viewKeyOf(get()) ?? ''), startedAt)
      }
      scheduleItems(set, get, event, owner, role === 'user')
      if (role === 'user' && !isSideKeyInState(owner || viewKeyOf(get()), realGet ? realGet() : get())) {
        // A new prompt is a new place the branch can be forked from.
        void get().refreshForkTargets(owner ? threadKey(owner) : viewKeyOf(get()))
      }
      break
    }
    case 'bash_execution_update': {
      // A command typed into the terminal drawer runs through the same RPC
      // command, but it belongs to the terminal rather than to the thread.
      if (typeof event.id === 'string' && event.id.startsWith('terminal-')) break
      scheduleItems(set, get, event, owner)
      break
    }
    case 'message_end':
    case 'message_update':
    case 'tool_execution_start':
    case 'tool_execution_update':
    case 'tool_execution_end':
    case 'compaction_start':
    case 'compaction_end':
    case 'extension_error':
    case 'client_notice': {
      // Compaction is a reading on the run, not run activity: `run.compaction`
      // says a manual compaction is under way while a settled idle run stays
      // settled. `liveRunActivityOf` deliberately does not read it as proof the
      // run is live, or compacting an old conversation would reopen a turn that
      // had already finished.
      if (event.type === 'compaction_start') {
        const startedAt = Date.now()
        const startedMonotonicAt = monotonicNow()
        set((state) => ({
          run: {
            ...state.run,
            compaction: {
              reason: String(event.reason ?? 'manual'),
              startedAt,
              startedMonotonicAt
            }
          }
        }))
      } else if (event.type === 'compaction_end') {
        set((state) => ({ run: { ...state.run, compaction: undefined } }))
      }
      if (event.type === 'extension_error') {
        if (pendingRewind && event.extensionPath === 'command:desktop-rewind' &&
          threadKey(pendingRewind.sessionKey) === threadKey(owner || viewKeyOf(get()))) {
          pendingRewind.error = typeof event.error === 'string' ? event.error : 'This message cannot be edited'
        }
        if (pendingUndoRewind && event.extensionPath === 'command:desktop-undo-rewind' &&
          threadKey(pendingUndoRewind.sessionKey) === threadKey(owner || viewKeyOf(get()))) {
          pendingUndoRewind.error = typeof event.error === 'string' ? event.error : 'The edit cannot be undone'
        }
        set((state) => ({
          run: state.run.settled ? state.run : { ...state.run, hadError: true }
        }))
      }
      let eventForItems = event
      if (event.type === 'tool_execution_end') {
        // Apply only this thread's queued start/updates first so its monotonic
        // clock can fill in when Pi omitted duration on completion.
        const timingKey = owner ? threadKey(owner) : viewKeyOf(get())
        drainPending(timingKey || undefined)
        const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : undefined
        const existing = toolCallId ? findTool(get().items, toolCallId) : undefined
        const terminal = existing &&
          (existing.status === 'ok' || existing.status === 'error' || existing.status === 'aborted')
        const startedMonotonicAt = toolCallId ? takeToolStart(timingKey, toolCallId) : undefined
        if (!terminal && toolCallId) {
          const supplied = typeof event.durationMs === 'number' &&
            Number.isFinite(event.durationMs) && event.durationMs >= 0
            ? event.durationMs
            : undefined
          const observed = supplied ?? (startedMonotonicAt !== undefined
            ? Math.max(0, monotonicNow() - startedMonotonicAt)
            : undefined)
          if (observed !== undefined) {
            recordToolDuration(timingKey, toolCallId, observed)
            if (supplied === undefined) eventForItems = { ...event, durationMs: observed }
          } else {
            eventForItems = {
              ...event,
              durationMs: undefined,
              __piDesktopDurationUnavailable: true
            }
          }
        }
      } else if (event.type === 'tool_execution_start') {
        const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : undefined
        const existing = toolCallId ? findTool(get().items, toolCallId) : undefined
        const terminal = existing &&
          (existing.status === 'ok' || existing.status === 'error' || existing.status === 'aborted')
        if (!terminal && toolCallId) {
          rememberToolStart(owner ? threadKey(owner) : viewKeyOf(get()), toolCallId)
        }
      }
      // Capture the reducer's tool `startedAt` at event arrival; if the start
      // waited for a paint frame, a fast tool could finish before that clock
      // was recorded. Apply tool completions synchronously too so phase reading
      // below inspects the settled tool list in a single pass.
      scheduleItems(
        set,
        get,
        eventForItems,
        owner,
        event.type === 'tool_execution_start' || event.type === 'tool_execution_end'
      )
      // The run phase is exported from what the transcript actually holds:
      // a tool that started means one is running, and the run only goes back
      // to "the model is answering" when none is left.
      if (event.type === 'tool_execution_start') {
        set((state) => ({
          run: { ...state.run, phase: phaseFor(state, 'tool_running'), settled: false }
        }))
      }
      if (event.type === 'tool_execution_end') {
        // The reducer has already normalized Pi's {content: [...]} result,
        // including the command recorded on the matching tool start. Use
        // exactly the same evidence here and on transcript replay.
        const items = get().items
        const id = typeof event.toolCallId === 'string' ? event.toolCallId : ''
        if (id && !event.isError) {
          const item = findTool(items, id)
          const created = item && createdPullRequestFromTool(item)
          const ownerKey = threadKey(owner ?? viewKeyOf(get()) ?? '')
          if (created && ownerKey) {
            rememberCreatedPullRequest(ownerKey, created, realSet ?? set, realGet ?? get)
            if (created.url) void get().refreshCreatedPullRequests([created.url], { maxAgeMs: 0 })
          }
          // `gh pr …` and a push are the only tools that make a pull request
          // reading stale; the settle reads one only for a run that ran them.
          if (ownerKey && item && pullRequestNewsFromTool(item)) {
            pullRequestNews.add(ownerKey)
          }
        }
        const still = items.some((item) => item.kind === 'tool' && item.status === 'running')
        set((state) => ({
          run: {
            ...state.run,
            phase: phaseFor(state, still ? 'tool_running' : 'working'),
            settled: false
          }
        }))
        // A file edit or a new file has landed on disk, so the review list is
        // already out of date while the run is still going. Waiting for
        // `agent_settled` made the panel show the previous batch of files for
        // the rest of the run. `refreshGit` reads the *active* project, so a
        // run in another conversation (including Side Chat) of the same project
        // is worth reading too — only a run in a different project is not.
        if (
          touchesWorkingTree(event.toolName) &&
          gitBelongsToView(get, realGet, owner)
        ) {
          workingTreeTouched.add(threadKey(owner ?? viewKeyOf(get()) ?? ''))
          get().scheduleGitRefresh()
        }
        // A tool result is part of the next prompt, and the session totals Pi
        // reports now include it. Pulling them here keeps the usage line and
        // the context ring moving between answers instead of jumping only at
        // `agent_settled`; the read is throttled per conversation.
        get().refreshLiveStats(owner ? threadKey(owner) : undefined)
      }
      if (event.type === 'message_end') {
        const message = event.message as { role?: unknown; timestamp?: unknown } | undefined
        if (message?.role === 'assistant' || (message?.role === undefined && get().run.modelTurnStartedAt !== undefined)) {
          // The answer's own window, not the whole run's: tool execution in
          // between is not model generation time.
          closeGenerationWindow(set)
          finishModelTiming(
            set,
            get,
            owner,
            typeof message?.timestamp === 'number' ? message.timestamp : undefined
          )
          // `agent_start` cleared the last Pi snapshot so the transcript could
          // drive the line; this is the first moment a new one is worth
          // reading. Without it the bar showed the previous totals (or zero,
          // when the live items had not landed their usage yet) until the run
          // settled, which is a long wait on a tool-heavy turn.
          get().refreshLiveStats(owner ? threadKey(owner) : undefined)
        }
      }
      // Only text moves the visible phase to generating. Thinking and tool
      // arguments still count as content for timing without changing that phase.
      if (event.type === 'message_update') {
        const payload = event.assistantMessageEvent as {
          type?: string
          delta?: unknown
          message?: { timestamp?: unknown }
        } | undefined
        const kind = payload?.type
        const textBlockStarted = kind === 'text_start'
        const contentDelta = (kind === 'text_delta' || kind === 'thinking_delta' || kind === 'toolcall_delta') &&
          typeof payload?.delta === 'string' &&
          payload.delta.length > 0
        const textDelta = kind === 'text_delta' && contentDelta
        // Output tokens also come from thinking and tool-call blocks, so the
        // answer's generation window starts at its first block of any kind.
        // TTFT is recorded separately from Pi's agent_start to first text delta.
        const generatingDelta =
          textBlockStarted ||
          textDelta ||
          kind === 'thinking_start' ||
          kind === 'thinking_delta' ||
          kind === 'toolcall_start' ||
          kind === 'toolcall_delta'
        const finished =
          kind === 'done' ||
          kind === 'text_end' ||
          kind === 'thinking_end' ||
          kind === 'toolcall_end'
        if (finished) {
          // Some providers close a message through `message_update:done`
          // instead of a top-level `message_end`; both bound TPS.
          closeGenerationWindow(set)
        }
        if (kind === 'done') {
          finishModelTiming(
            set,
            get,
            owner,
            typeof payload?.message?.timestamp === 'number' ? payload.message.timestamp : undefined
          )
          // Some providers close a message through `message_update:done` and
          // never emit a top-level `message_end`; the statistics read must
          // not depend on which of the two shapes the provider chose.
          get().refreshLiveStats(owner ? threadKey(owner) : undefined)
        }
        const currentState = get()
        const needsFirstToken = contentDelta && currentState.run.firstTokenAt === undefined
        const needsWindowStart = generatingDelta && currentState.run.messageGenerationStartedAt === undefined
        const needsPhase = textDelta && currentState.run.phase !== phaseFor(currentState, 'generating')
        // Paint the first words with the phase transition. Following deltas
        // stay on the frame batch, including those from other conversations.
        if (needsPhase) drainPending(owner ?? viewKeyOf(currentState))
        // The same boundary Pi's process samples (request start → first
        // visible text), read by the client. It is only a fallback: the
        // extension's status replaces it when it arrives, and a process that
        // never loads the extension still gets a reading.
        const needsTtft =
          textDelta &&
          currentState.run.ttftMs === undefined &&
          currentState.run.modelTurnStartedAt !== undefined
        if (needsFirstToken || needsWindowStart || needsPhase || needsTtft) {
          const now = Date.now()
          const monotonic = monotonicNow()
          const rendererTtft =
            needsTtft && currentState.run.modelTurnStartedAt !== undefined
              ? Math.max(0, monotonic - currentState.run.modelTurnStartedAt)
              : undefined
          set((state) => ({
            run: {
              ...state.run,
              ...(textDelta ? { phase: phaseFor(state, 'generating') } : {}),
              settled: false,
              ...(needsFirstToken
                ? { firstTokenAt: now }
                : {}),
              // A stalled request is not a latency reading, and neither
              // reader keeps one.
              ...(rendererTtft !== undefined && rendererTtft <= MAX_TTFT_MS
                ? { ttftMs: rendererTtft, ttftSource: 'renderer' as const }
                : {}),
              // The start of this answer's generation window. It stays until
              // the block ends, so TPS never counts a tool gap.
              ...(state.run.messageGenerationStartedAt === undefined
                ? { messageGenerationStartedAt: monotonic }
                : {})
            }
          }))
        }
      }
      break
    }
    case 'extension_ui_request': {
      handleExtensionUi(set, get, event as unknown as ExtensionUiRequest, owner, realGet, realSet)
      break
    }
    default:
      break
  }
}

/**
 * Apply one `extension_ui_request`.
 *
 * Dialog methods block the agent until an answer arrives, so they queue per
 * conversation in FIFO order (`uiRequests`, with `uiRequest === uiRequests[0]`).
 * The rest are fire-and-forget decorations or editor updates.
 */
function handleExtensionUi(
  set: SetState,
  get: GetState,
  request: ExtensionUiRequest,
  owner?: string,
  realGet?: GetState,
  realSet?: SetState
): void {
  const taggedRequest: ExtensionUiRequest = {
    ...request,
    sessionKey: request.sessionKey || (owner ? threadKey(owner) : undefined),
    ownerId: request.ownerId || owner
  }
  switch (taggedRequest.method) {
    case 'select':
    case 'confirm':
    case 'input':
    case 'editor': {
      const now = Date.now()
      if (!extensionUiReceivedAt.has(taggedRequest.id)) {
        extensionUiReceivedAt.set(taggedRequest.id, now)
      }
      // Queue blocking dialogs FIFO per thread so concurrent prompts (for
      // example from background sessions or sibling subagents) never drop.
      set((state) => {
        const existing = state.uiRequest
          ? (state.uiRequests?.length ? state.uiRequests : [state.uiRequest])
          : []
        const nextQueue = existing.some((entry) => entry.id === taggedRequest.id)
          ? existing
          : [...existing, taggedRequest]
        return {
          uiRequests: nextQueue,
          uiRequest: nextQueue[0],
          run: { ...state.run, phase: phaseFor(state, 'waiting_approval') }
        }
      })
      // Pi auto-resolves timed dialogs agent-side without emitting a cancel
      // record. Prune the stale UI entry shortly after the deadline without
      // sending a late `respondUi`, so the modal never sticks over the app.
      if (
        typeof taggedRequest.timeout === 'number' &&
        Number.isFinite(taggedRequest.timeout) &&
        taggedRequest.timeout > 0 &&
        !extensionUiExpiryTimers.has(taggedRequest.id)
      ) {
        const receivedAt = extensionUiReceivedAt.get(taggedRequest.id) ?? now
        const delay = Math.max(0, receivedAt + taggedRequest.timeout + EXTENSION_UI_TIMEOUT_GRACE_MS - Date.now())
        const requestId = taggedRequest.id
        const targetOwner = owner || taggedRequest.sessionKey || taggedRequest.ownerId
        const timer = setTimeout(() => {
          extensionUiExpiryTimers.delete(requestId)
          extensionUiReceivedAt.delete(requestId)
          const storeGet = realGet ?? get
          const storeSet = realSet ?? set
          const currentState = storeGet()
          const candidateKey = targetOwner ? threadKey(targetOwner) : ''
          let resolvedKey = ''
          if (
            candidateKey &&
            currentState.threads[candidateKey] &&
            pendingDialogsFor(currentState.threads[candidateKey], currentState.threads[candidateKey]?.uiRequest).some(
              (entry) => entry.id === requestId
            )
          ) {
            resolvedKey = candidateKey
          } else {
            for (const key in currentState.threads) {
              const thread = currentState.threads[key]
              if (pendingDialogsFor(thread, thread.uiRequest).some((entry) => entry.id === requestId)) {
                resolvedKey = key
                break
              }
            }
          }
          if (resolvedKey) {
            bindSet(storeSet, storeGet, resolvedKey)((current) => {
              const existing = pendingDialogsFor(storeGet().threads[resolvedKey], current.uiRequest)
              if (!existing.some((entry) => entry.id === requestId)) return {}
              const remaining = existing.filter((entry) => entry.id !== requestId)
              return {
                uiRequests: remaining,
                uiRequest: remaining[0],
                run:
                  current.run.phase === 'waiting_approval'
                    ? { ...current.run, phase: phaseAfterDialog(current, remaining.length) }
                    : current.run
              }
            })
          } else if (
            (currentState.uiRequests ?? []).some((entry) => entry.id === requestId) ||
            currentState.uiRequest?.id === requestId
          ) {
            storeSet((current) => {
              const existing = current.uiRequests?.length
                ? current.uiRequests
                : current.uiRequest
                  ? [current.uiRequest]
                  : []
              const remaining = existing.filter((entry) => entry.id !== requestId)
              return {
                uiRequests: remaining,
                uiRequest: remaining[0],
                run:
                  current.run.phase === 'waiting_approval'
                    ? { ...current.run, phase: phaseAfterDialog(current, remaining.length) }
                    : current.run
              }
            })
          }
        }, delay)
        extensionUiExpiryTimers.set(requestId, timer)
      }
      break
    }
    case 'notify': {
      // Extension "info" is terminal chatter — startup banners such as
      // "Ponytail loaded: full" arrive on every cold start. Only a warning or
      // an error is worth interrupting what the user is writing. MCP and skill
      // plugins also publish their own startup state through this channel;
      // those lines belong to the plugin, not the conversation, and are
      // deliberately kept out of the composer's toast slot.
      const level = request.notifyType ?? 'info'
      const message = stripAnsi(request.message ?? '')
      if ((level === 'warning' || level === 'error') && !isMcpOrSkillChatter(message)) {
        const topState = realGet ? realGet() : get()
        const viewKey = viewKeyOf(topState)
        const canonicalOwner = owner ? threadKey(owner) : ''
        const isSide = isSideKeyInState(canonicalOwner, topState)
        const isBackground = Boolean(
          canonicalOwner && canonicalOwner !== (viewKey ? threadKey(viewKey) : '')
        )
        const title = isSide
          ? translate('Side chat', topState.settings.language ?? 'en')
          : isBackground
            ? activeConversationTitle(topState.sessions, topState.threads, canonicalOwner)
            : ''
        const attributed = title ? `[${title}] ${message}` : message
        ;(realGet ?? get)().showToast(attributed, level)
      }
      break
    }
    case 'setStatus': {
      const key = request.statusKey
      if (!key) break
      if (key === GENERATION_TIMING_STATUS_KEY) {
        let sample: { ttftMs?: unknown }
        try { sample = JSON.parse(request.statusText ?? '') } catch { break }
        const ttftMs = sample?.ttftMs
        const state = get()
        // One source sample per run. The renderer's fallback is not a source
        // sample: it stands in only until this arrives, so it may be replaced
        // (and it was never persisted before that).
        if (typeof ttftMs !== 'number' || !Number.isFinite(ttftMs) || ttftMs < 0 ||
            state.run.settled || !state.run.runId ||
            (state.run.ttftMs !== undefined && state.run.ttftSource !== 'renderer')) break
        recordTtftDuration(owner ? threadKey(owner) : viewKeyOf(state), state.run.runId, ttftMs)
        set((current) => ({ run: { ...current.run, ttftMs, ttftSource: 'extension' } }))
        break
      }
      if (key === SUBAGENT_EDITOR_CANCEL_STATUS_KEY) {
        let cancellation: { requestId?: unknown }
        try { cancellation = JSON.parse(request.statusText ?? '') } catch { break }
        const requestId = cancellation?.requestId
        const state = get()
        const queue = state.uiRequest
          ? (state.uiRequests?.length ? state.uiRequests : [state.uiRequest])
          : []
        if (typeof requestId !== 'string' || !queue.some((entry) => entry.id === requestId)) break
        clearExtensionUiMeta([requestId])
        const sessionKey = taggedRequest.sessionKey || viewKeyOf(state)
        set((current) => {
          const currentQueue = current.uiRequest
            ? (current.uiRequests?.length ? current.uiRequests : [current.uiRequest])
            : []
          const remaining = currentQueue.filter((entry) => entry.id !== requestId)
          return {
            uiRequests: remaining,
            uiRequest: remaining[0],
            run:
              current.run.phase === 'waiting_approval'
                ? { ...current.run, phase: phaseAfterDialog(current, remaining.length) }
                : current.run
          }
        })
        void window.pi.runtime.respondUi(requestId, { confirmed: false, cancelled: true }, sessionKey)
          .catch((error: unknown) => get().showToast(messageOf(error), 'error'))
        break
      }
      if (key === CONTEXT_BREAKDOWN_STATUS_KEY) {
        const contextBreakdown = parseRequestContextBreakdown(request.statusText)
        if (contextBreakdown) {
          const targetKey = taggedRequest.sessionKey
          const canonicalOwner = owner ? threadKey(owner) : undefined
          if (targetKey && targetKey !== canonicalOwner && realSet && realGet) {
            bindSet(realSet, realGet, targetKey)({ contextBreakdown })
          } else {
            set({ contextBreakdown })
          }
        }
        break
      }
      if (key === TASK_MODE_STATUS_KEY) {
        const mode = request.statusText
        if (isAgentMode(mode)) set({ agentMode: mode, hasLiveTaskMode: true })
        break
      }
      // Both Goal and Swarm statuses carry structured JSON. Collapsing
      // whitespace on the raw JSON string destroys indentation inside live
      // worker code blocks, diffs, and paths with consecutive spaces.
      const text = key === GOAL_STATUS_KEY || key === SWARM_STATUS_KEY
        ? request.statusText ?? ''
        : request.statusText ? stripAnsi(request.statusText).replace(/\s+/g, ' ').trim() : ''
      set((state) => ({
        uiStatuses: replaceUiStatus(state.uiStatuses, key, text),
        ...(key === GOAL_STATUS_KEY ? { hasLiveTaskMode: true } : {})
      }))
      break
    }
    case 'setWidget': {
      const key = request.widgetKey
      if (!key) break
      set((state) => ({
        uiWidgets: request.widgetLines
          ? [
              ...state.uiWidgets.filter((entry) => entry.key !== key),
              {
                key,
                lines: request.widgetLines!.map((line) => stripAnsi(line)),
                placement: request.widgetPlacement ?? 'aboveEditor'
              }
            ]
          : state.uiWidgets.filter((entry) => entry.key !== key)
      }))
      break
    }
    case 'setTitle': {
      set({ uiTitle: request.title ? stripAnsi(request.title) : request.title })
      break
    }
    case 'set_editor_text': {
      const nextText = request.text ?? ''
      const targetKey = taggedRequest.sessionKey
        ? threadKey(taggedRequest.sessionKey)
        : owner
          ? threadKey(owner)
          : ''
      const topState = realGet ? realGet() : get()
      const currentView = viewKeyOf(topState)
      const isViewed = !realGet || !targetKey || targetKey === (currentView ? threadKey(currentView) : '')
      if (targetKey && realSet) {
        realSet((state) => {
          const previous = state.drafts[targetKey] ?? { text: '', images: [] }
          const nextDrafts = { ...state.drafts, [targetKey]: { ...previous, text: nextText } }
          persistDraftSnapshot(state, nextDrafts, undefined, { debounce: true })
          return {
            drafts: nextDrafts,
            composerTexts: { ...state.composerTexts, [targetKey]: nextText },
            ...(isViewed ? { composerText: nextText } : {})
          }
        })
      } else if (isViewed) {
        set((state) => ({
          composerText: nextText,
          ...(targetKey ? { composerTexts: { ...state.composerTexts, [targetKey]: nextText } } : {})
        }))
      }
      break
    }
    default:
      break
  }
}

/** Rebuild the thread from the session history (after switching sessions). */
export function hydrateFromMessages(messages: AgentMessage[]): ThreadItem[] {
  return itemsFromMessages(messages)
}
