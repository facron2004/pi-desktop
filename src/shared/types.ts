/**
 * Shared type contracts between the Electron main process, the preload bridge
 * and the renderer. Everything crossing the IPC boundary is described here.
 */
import type { ProviderConnection, ProviderModel, ProviderPreset, ProviderProbeResult, ProviderProfile, SaveProviderInput } from './providers'
import type { TurnUndoEdit, TurnUndoPreview } from './turn-undo'
import type { HookConfig, HookRule } from './hooks'
import type { SessionTimingBatch, SessionTimingReadResult } from './session-timing'
import type {
  SessionRuntimeRole,
  SideChatReference,
  SideChatStagePromptInput,
  SideChatStateSnapshot
} from './side-chat'
export * from './side-chat'
import type {
  CreateResourceInput,
  ManagedPackage,
  MarketplaceActionResult,
  MarketplaceEntry,
  MarketplaceInstallProgress,
  MarketplaceInstallResult,
  MarketplacePackageDetails,
  MarketplaceSetupInput,
  MarketplaceSetupResult,
  MarketplaceSetupStatus,
  MarketplaceSnapshot,
  PiCatalogPage,
  PiCatalogQuery
} from './marketplace'
export type {
  CreateResourceInput,
  ManagedPackage,
  MarketplaceActionResult,
  MarketplaceInstallProgress,
  MarketplaceInstallResult,
  MarketplacePackageDetails,
  MarketplaceSetupInput,
  MarketplaceSetupResult,
  MarketplaceSetupStatus,
  MarketplaceSnapshot,
  PiCatalogPage,
  PiCatalogQuery
} from './marketplace'

/** Maximum image payload shared by file picking, drops, paste and image writes. */
export const MAX_IMAGE_DATA_BYTES = 24 * 1024 * 1024
/** Keep aggregate inline images below the Pi RPC record limit, leaving room for the prompt. */
export const MAX_COMPOSER_IMAGE_BYTES = 30 * 1024 * 1024

/** Maximum prompt length accepted by the remote phone companion. */
export const MAX_REMOTE_MESSAGE_CHARS = 100_000

/** Maximum conversation name length accepted by the remote phone companion. */
export const MAX_REMOTE_SESSION_NAME_CHARS = 120

/** Maximum query length accepted by search inputs and main-process search handlers. */
export const MAX_SEARCH_QUERY_LENGTH = 512

/* ------------------------------------------------------------------ *
 * Image generation
 * ------------------------------------------------------------------ */

/** Image models offered by the gateway's image generation endpoint. */
export const IMAGE_MODELS = [
  'codex/gpt-image-2',
  'grok/grok-imagine-image',
  'grok/grok-imagine-image-quality',
  'workbuddy/hunyuan-image-alpha',
  'antigravity/gemini-3.1-flash-image',
  'minimax-code/MiniMax-Image',
  'sensenova-token-plan/sensenova-u1.5-lite'
] as const

export const IMAGE_SIZES = ['1024x1024', '1536x1024', '1024x1536', '16:9', '9:16'] as const
export const IMAGE_QUALITIES = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export const DEFAULT_IMAGE_SIZE = '1024x1024'
export const DEFAULT_IMAGE_QUALITY = 'auto'
export const DEFAULT_IMAGE_OUTPUT_DIR = 'output/generated'

export interface ImageGenerationRequest {
  prompt: string
  /** Empty means the gateway's configured default image model. */
  model?: string
  size?: string
  quality?: string
  /** 1..4, clamped by the service. */
  n?: number
  /** Workspace-relative directory; never absolute and never containing '..'. */
  outputDir?: string
}

export interface GeneratedImage {
  /** Absolute path inside the workspace. */
  path: string
  name: string
  mimeType: string
  size: number
  width?: number
  height?: number
  model?: string
  prompt: string
  createdAt: number
}

/* ------------------------------------------------------------------ *
 * Pi RPC protocol
 * ------------------------------------------------------------------ */

export interface RpcResponse<T = unknown> {
  id?: string
  type: 'response'
  command: string
  success: boolean
  data?: T
  error?: string
}

/** Any record Pi writes to stdout that is not a command response. */
export interface PiEvent {
  type: string
  [key: string]: unknown
}

export interface RuntimeEvent {
  ownerId: string
  event: PiEvent
}

export interface RuntimeStatusEvent {
  ownerId: string
  status: RuntimeStatus
}

export interface RuntimeRekey {
  from: string
  to: string
  /** Startup replaced a file that had not been persisted, rather than forking it. */
  replace?: boolean
}

/**
 * The first prompt a brand-new conversation accepted for a run.
 *
 * Pi persists a user message only at its `message_end`, which arrives after
 * `agent_start`, so a reader who wants the title before the answer exists must
 * be handed the prompt itself rather than read it back from the session file.
 */
export interface RuntimePromptEvent {
  ownerId: string
  message: string
}

export interface RuntimeStderrPayload {
  ownerId?: string
  line: string
}

export interface RuntimeQueueEvent {
  ownerId: string
  cwd: string
  queued: boolean
  position?: number
  holderOwnerId?: string
  holderCwd?: string
  externalHolder?: boolean
}

/* ------------------------------------------------------------------ *
 * Content blocks / messages
 * ------------------------------------------------------------------ */

export interface TextContent {
  type: 'text'
  text: string
  textSignature?: string
}

export interface ImageContent {
  type: 'image'
  data: string
  mimeType: string
}

/** Pi returns queue text. Desktop can also restore images from its directory queue. */
export type ClearedQueuePrompt = string | { text: string; images: Omit<ImageContent, 'type'>[] }

export interface ClearedRuntimeQueue {
  steering: ClearedQueuePrompt[]
  followUp: ClearedQueuePrompt[]
  queueError?: string
}

export interface ThinkingContent {
  type: 'thinking'
  thinking: string
  thinkingSignature?: string
  redacted?: boolean
}

export interface ToolCallContent {
  type: 'toolCall'
  id: string
  name: string
  arguments: Record<string, unknown>
  namespace?: string
}

export type ContentBlock = TextContent | ImageContent | ThinkingContent | ToolCallContent

export interface Usage {
  cacheUnknown?: boolean
  unknownCacheInput?: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  totalTokens: number
  cost?: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    total: number
  }
}

export interface AgentMessage {
  role: string
  content: string | ContentBlock[]
  timestamp: number
  /** ID of the enclosing session entry when supplied by replay. */
  entryId?: string
  /** Structured main-conversation references attached to a Side Chat user message. */
  sideRefs?: SideChatReference[]
  usage?: Usage
  stopReason?: string
  errorMessage?: string
  api?: string
  provider?: string
  model?: string
  thinkingLevel?: string
  toolCallId?: string
  toolName?: string
  isError?: boolean
  [key: string]: unknown
}

export interface ModelInfo {
  id: string
  name: string
  api: string
  provider: string
  baseUrl?: string
  reasoning: boolean
  input: string[]
  contextWindow: number
  maxTokens: number
  cost?: Record<string, number>
}

export interface PiCommand {
  name: string
  description?: string
  /** `app` covers the commands the desktop app itself provides. */
  source: 'extension' | 'prompt' | 'skill' | 'app'
  /** The command needs an argument, so it is typed rather than run. */
  takesArgument?: boolean
  sourceInfo?: {
    path?: string
    source?: string
    scope?: string
    origin?: string
    baseDir?: string
  }
}

/**
 * A user message Pi reports as a fork point, including entries on other branches.
 *
 * Pi forks *before* the message, so the new branch keeps everything that came
 * earlier and the prompt itself comes back as text for the user to re-send.
 */
export interface ForkTarget {
  entryId: string
  text: string
}

/** What the app shell is asked to show in the inspector. */
export interface InspectorRequest {
  tab?: 'changes' | 'files' | 'review' | 'browser' | 'canvas' | 'side-chat' | 'context' | 'swarm'
  /** A file to open, optionally at a line. */
  file?: string
  line?: number
  /** An absolute http(s) URL to load in the Browser page. */
  url?: string
  /** An absolute image path for the Canvas to import. */
  image?: string
}

export interface PiState {
  model?: ModelInfo
  thinkingLevel?: string
  isStreaming: boolean
  isCompacting: boolean
  steeringMode?: string
  followUpMode?: string
  sessionFile?: string
  sessionId?: string
  sessionName?: string
  autoCompactionEnabled?: boolean
  autoRetryEnabled?: boolean
  messageCount?: number
  pendingMessageCount?: number
}

export interface SessionStats {
  sessionFile?: string
  sessionId?: string
  userMessages: number
  assistantMessages: number
  toolCalls: number
  toolResults: number
  totalMessages: number
  /**
   * Token totals for the whole session. This is not the `Usage` shape an
   * assistant message carries — Pi reports the sum under `total`.
   */
  tokens: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    total: number
  }
  cost: number
  contextUsage?: {
    tokens: number | null
    contextWindow: number
    percent: number | null
  }
}

/** Approximate token breakdown from the current request or saved session. */
export interface ContextBreakdown {
  systemPrompt: number | null
  toolDefinitions: number | null
  conversationMessages: number | null
  source: 'request' | 'session'
  /**
   * What these rows describe: Pi's context reading at the moment the split was
   * taken. It is not necessarily what the ring shows now — the panel opened
   * later, or the conversation was compacted or continued since — so the rows
   * are proportions of this number and have to be rescaled to the reading on
   * screen before they are printed.
   */
  total?: number | null
}

export const CONTEXT_BREAKDOWN_STATUS_KEY = 'pi-desktop-context-breakdown'
export const GENERATION_TIMING_STATUS_KEY = 'pi-desktop-generation-timing'
/**
 * A request that needs longer than this to emit its first visible token is a
 * stalled boundary, not a latency reading: measuring it would poison the
 * average. One number for both readers of the boundary — the extension in
 * Pi's process and the renderer's own fallback.
 */
export const MAX_TTFT_MS = 120_000
export const SUBAGENT_EDITOR_PENDING_STATUS_KEY = 'pi-desktop-subagent-editor-pending'
export const SUBAGENT_EDITOR_CANCEL_STATUS_KEY = 'pi-desktop-subagent-editor-cancel'
export const TASK_MODE_STATUS_KEY = 'pi-desktop-mode'
export const PLAN_REVIEW_TITLE = 'Plan ready to review'
export const ASK_USER_TOOL_NAME = 'desktop_ask_user'
export const SKILL_TOOL_NAME = 'desktop_skill'
export const GOAL_STATUS_KEY = 'pi-desktop-goal'
export const GOAL_CONTINUE_CUSTOM_TYPE = 'desktop-goal-continue'
/**
 * A session marker written when Pi starts a run.
 *
 * A reopened conversation used to infer an interjection from record adjacency
 * — a user message after a tool result — but a prompt sent after a run that
 * ended on one (Goal Mode's finish tool, a rejected plan, a stop) looks the
 * same on disk and was folded into the finished turn. The marker sits between
 * those records, so hydration can tell the two apart: the next user message is
 * the prompt that opened this run, not an interjection into the last one.
 */
export const RUN_START_CUSTOM_TYPE = 'pi-desktop-run-start'

/* ------------------------------------------------------------------ *
 * Extension UI sub-protocol
 * ------------------------------------------------------------------ */

/**
 * A user-interaction request raised by a Pi extension.
 *
 * Dialog methods (`select`, `confirm`, `input`, `editor`) block the agent
 * until the client answers with an `extension_ui_response` carrying the
 * same `id`. The remaining methods are fire-and-forget.
 */
export interface ExtensionUiRequest {
  type: 'extension_ui_request'
  id: string
  method: ExtensionUiMethod
  title?: string
  message?: string
  /** Added by main for tool calls awaiting the user's approval. */
  approval?: ToolApproval
  placeholder?: string
  prefill?: string
  options?: string[]
  /** Milliseconds before the agent resolves the request on its own. */
  timeout?: number
  notifyType?: 'info' | 'warning' | 'error'
  statusKey?: string
  statusText?: string
  widgetKey?: string
  widgetLines?: string[]
  widgetPlacement?: 'aboveEditor' | 'belowEditor'
  text?: string
  /** Originating runtime/session key so responses route back to the correct session. */
  sessionKey?: string
  ownerId?: string
}

export type ExtensionUiMethod =
  | 'select'
  | 'confirm'
  | 'input'
  | 'editor'
  | 'notify'
  | 'setStatus'
  | 'setWidget'
  | 'setTitle'
  | 'set_editor_text'

/** The answer sent back to the agent for a blocking dialog. */
export interface ExtensionUiResponse {
  value?: string
  confirmed?: boolean
  cancelled?: boolean
}

/* ------------------------------------------------------------------ *
 * App domain
 * ------------------------------------------------------------------ */

/**
 * The tint a project icon can wear.
 *
 * The eight hues are the ones MCode offers; each maps to one token, so the
 * colour never appears as a literal in a component.
 */
export type ProjectIconColor =
  | 'neutral'
  | 'yellow'
  | 'orange'
  | 'green'
  | 'blue'
  | 'purple'
  | 'pink'
  | 'red'

export interface Workspace {
  id: string
  path: string
  name: string
  /** Activity metadata; the sidebar order is the array order, never this. */
  lastOpenedAt: number
  /**
   * When the folder was added to the list. A registered project has this from
   * the write that created it; one discovered from a session on disk may not,
   * and a reader must then fall back to its oldest conversation rather than
   * printing 1970.
   */
  createdAt?: number
  folders?: string[]
  /**
   * The reader's own trust choice for this project. Absent means the workspace
   * has not been asked about, and the `trustProject` setting is the default.
   */
  trust?: boolean
  /** Emoji the project wears instead of the folder icon. */
  icon?: string
  /** Tint of the project icon. */
  iconColor?: ProjectIconColor
}

export interface SessionMeta {
  /** Session id from the file header. */
  id: string
  /** Absolute path of the .jsonl session file. */
  file: string
  /** Working directory the session belongs to; empty for chats without a project. */
  cwd: string
  /** User-assigned session name, when present. */
  name?: string
  /** First user message on the active branch, used as the list preview. */
  preview: string
  /**
   * When the conversation was started, from the `timestamp` of Pi's session
   * header — the first line of the JSONL, written once when the file is
   * created. Absent when a session file has no header timestamp, so a reader
   * must treat 0/undefined as "unknown" rather than as 1970.
   */
  createdAt?: number
  /** ISO timestamp of the last activity. */
  updatedAt: number
  messageCount: number
  model?: string
}
/**
 * What a refresh changed, for a renderer that already holds the list: a library of
 * six thousand conversations answers a turn with one row instead of every row.
 */
export interface SessionListDelta {
  /** Rows that were read again: new conversations, and the one that grew. */
  changed: SessionMeta[]
  /** Files that are no longer part of the library (their rows have to go). */
  removed: string[]
  /** How many rows the listing holds, so a caller can notice a stale count. */
  total: number
}

export type ContextCategory =
  | 'system' | 'preamble' | 'rules' | 'docs' | 'addendum' | 'project_context'
  | 'skills' | 'model' | 'cwd' | 'otherSection' | 'toolGuide' | 'definition' | 'mcpDefinition'
  | 'user' | 'assistant' | 'thinking' | 'toolCall' | 'toolResult' | 'toolError'
  | 'bashExecution' | 'bashOutput' | 'custom' | 'compactionSummary' | 'branchSummary' | 'image'

/** A disjoint part of the snapshot, measured before preview limits. */
export interface ContextMeasure {
  group: ContextEntry['group']
  category: ContextCategory
  tool?: string
  count: number
  chars: number
}

/** Identify the same row in a live stream or a saved replay. Count equal
 * timestamps backwards because compaction can remove a prefix of the thread. */
export type ContextAnchor =
  | { kind: 'user' | 'assistant' | 'bash'; timestamp: number; fromEnd: number }
  | { kind: 'tool'; toolCallId: string; timestamp?: number }

/** Read-only text for the context inspector. No raw payloads or image bytes. */
export interface ContextEntry {
  anchor?: ContextAnchor
  /** The original message shared by its text and tool call previews. */
  messageIndex?: number
  group: 'system' | 'tools' | 'messages'
  category: ContextCategory
  name?: string
  text: string
  chars: number
  images?: number
}

/** One original Pi message can span several inspector entries (text, calls,
 * images). Reference those previews rather than copying their bodies again. */
export interface ContextTurnMessage {
  anchor?: ContextAnchor
  category: ContextCategory
  weight: number
  entryStart: number
  entryCount: number
  name?: string
  target?: string
  thinking?: boolean
  incomplete?: boolean
}

export interface ContextTurn {
  /** Number within the retained context. Zero holds the unassigned prefix. */
  number: number
  prompt: string
  goal?: boolean
  weight: number
  count: number
  messages: ContextTurnMessage[]
}

export interface SessionContextSnapshot {
  snapshotId?: string
  source: 'live' | 'saved' | 'empty'
  partial: boolean
  historyPartial: boolean
  measures: ContextMeasure[]
  turns: ContextTurn[]
  entries: ContextEntry[]
}

export interface SessionHydrationResult {
  messages: AgentMessage[]
  /** The file's own header identifies a root session, not a fork or clone. */
  originalSession?: true
  /** True when messages are only the bounded tail of a larger session file. */
  historyTruncated: boolean
  taskMode?: SessionTaskMode
  /**
   * Tool outputs this hydration shortened, keyed by tool call id.
   *
   * A reopened conversation carries a preview of each long tool output; the
   * reader fetches the full text through `sessions.toolOutput` when the row is
   * opened. Live events are never shortened — the stream is the conversation's
   * truth, and this is only the copy the disk hydration is given.
   */
  toolOutputsTruncated?: Array<{ toolCallId: string; chars: number; image?: boolean; details?: boolean }>
}

export type SessionExportResult =
  | { cancelled: true }
  | { cancelled: false; path: string; openError?: string }

/** A conversation the tray's right-click popup offers to open. */
export interface TrayConversation {
  /** Stable key used to find the conversation when the item is clicked. */
  key: string
  /** Short display title (session name or first prompt), already truncated. */
  title: string
  /** True while the agent is actively working in this conversation. */
  isStreaming: boolean
}

/** Labels the tray popup renders, localised in the main process. */
export interface TrayPopupLabels {
  show: string
  running: string
  recent: string
  quit: string
  empty: string
}

/** Everything the frameless tray popup needs to draw itself. */
export interface TrayPopupState {
  running: TrayConversation[]
  recent: TrayConversation[]
  labels: TrayPopupLabels
  /** Effective appearance so a reused tray popup follows live theme switches. */
  theme?: 'dark' | 'light'
}

/** Native Chromium edit actions invoked by the application's Edit menu. */
export type AppEditCommand = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'delete' | 'selectAll'

/** Actions dispatched from the native macOS application menu to the renderer. */
export type AppMenuAction =
  | 'new-chat'
  | 'new-project'
  | 'export-html'
  | 'export-markdown'
  | 'settings'
  | 'toggle-sidebar'
  | 'toggle-tools-panel'
  | 'toggle-task-panel'
  | 'toggle-side-chat'
  | 'open-changes'
  | 'open-review'
  | 'open-files'
  | 'open-browser'
  | 'open-swarm'
  | 'toggle-terminal'
  | 'open-scheduled'
  | 'open-marketplace'
  | 'session-tree'
  | 'search-conversation'
  | 'compact'
  | 'shortcuts'
  | 'command-palette'
  | 'check-updates'
  | 'about'

/** A conversation renamed in the main process, pushed so the UI can re-read it. */
export interface SessionNameChange {
  file: string
  name: string
}

export type ScheduledTaskSchedule =
  | { kind: 'once'; at: number }
  | { kind: 'daily'; time: string }
  | { kind: 'weekly'; time: string; weekday: number }

export type ScheduledTaskStatus = 'running' | 'completed' | 'error' | 'aborted'

export interface ScheduledTaskInput {
  title: string
  prompt: string
  workspaceId: string
  schedule: ScheduledTaskSchedule
  /** Pi model as `provider/model`. Unset follows the app's default model. */
  model?: string
  /** Pi reasoning effort. Unset follows the app's default effort. */
  thinkingLevel?: string
  /**
   * `new` (the default) starts a fresh conversation for every run. `reuse`
   * continues the conversation the previous run wrote, so the agent keeps its
   * earlier work in context.
   */
  sessionMode?: ScheduledTaskSessionMode
}

/** How a scheduled run's conversation is chosen. */
export type ScheduledTaskSessionMode = 'new' | 'reuse'

export interface ScheduledTask extends ScheduledTaskInput {
  id: string
  enabled: boolean
  createdAt: number
  nextRunAt?: number
  lastRunAt?: number
  lastStatus?: ScheduledTaskStatus
  lastError?: string
  lastSessionFile?: string
  /**
   * The conversation a `reuse` task continues. Written by the service after a
   * run writes its session. Cleared when the task changes projects or goes back to `new`.
   */
  reuseSessionFile?: string
}

/**
 * One hit of a full-text search over the conversations on disk.
 *
 * The snippet is a single line of text around the match, so the sidebar can
 * show why a conversation matched without loading the whole session.
 */
export interface SessionSearchHit {
  file: string
  sessionId: string
  /** Name the user gave the conversation, when it has one. */
  name?: string
  /** First user message on the active branch, used when there is no name. */
  preview: string
  cwd: string
  updatedAt: number
  role: 'user' | 'assistant'
  snippet: string
  /** Where the query sits inside `snippet`, in UTF-16 code units. */
  matchStart: number
  matchLength: number
  messageIndex: number
}

export interface TokenUsageMetrics {
  unknownCacheInput?: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  totalTokens: number
  cost: number
}

export interface PeriodUsage {
  period: 'today' | 'week' | 'month' | 'allTime'
  tokens: TokenUsageMetrics
  conversationsCount: number
  messageCount: number
}

export interface ModelUsageStat {
  model: string
  totalTokens: number
  input: number
  output: number
  messageCount: number
  cost: number
}

export interface DailyUsageStat {
  unknownCacheInput?: number
  date: string
  totalTokens: number
  conversationsCount: number
  messageCount: number
  /** Token split for the day, when the aggregator has it. */
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  cost?: number
}

export interface AggregatedUsageStats {
  today: PeriodUsage
  week: PeriodUsage
  month: PeriodUsage
  allTime: PeriodUsage
  byModel: ModelUsageStat[]
  recentDays: DailyUsageStat[]
  heatmapDays?: DailyUsageStat[]
  updatedAt: number
}

/* ------------------------------------------------------------------ *
 * Git
 * ------------------------------------------------------------------ */

/** One entry of `git status --porcelain`, with its line counts when known. */
export interface GitFileStatus {
  path: string
  /** The path a rename or copy came from. */
  oldPath?: string
  /** Index (staged) status code, as git reports it: M, A, D, R, … */
  index: string
  /** Worktree status code. */
  worktree: string
  staged: boolean
  untracked: boolean
  added?: number
  removed?: number
}

export interface GitStatus {
  /** False when the open folder is not inside a git work tree. */
  isRepo: boolean
  /** Top level of the work tree. */
  root?: string
  branch?: string
  /** Short hash of HEAD, when the repository has a commit. */
  head?: string
  /** True when HEAD points at a commit rather than a branch. */
  detached: boolean
  /** Commits the branch is ahead of and behind its upstream. */
  ahead: number
  behind: number
  files: GitFileStatus[]
  staged: number
  unstaged: number
  /** No changes in the working tree and nothing untracked. */
  clean: boolean
  /** The read skipped the ± line counts; `git.lineCounts` fills them in. */
  countsPending?: boolean
  /** Operational error when git failed (timeout, ownership, missing binary). Absent for a plain non-repo folder. */
  error?: string
}

/** How GitHub says a pull request ended. */
export type PullRequestState = 'open' | 'merged' | 'closed'

/** The pull request GitHub has for the branch of the open project. */
export interface GitPullRequest {
  number: number
  title: string
  state: PullRequestState
  /** An open draft is still a pull request; it is just not ready for review. */
  isDraft: boolean
  /** The PR's page on GitHub. */
  url: string
  /** The branch the pull request came from, as GitHub names it. */
  headBranch?: string
  /** The branch the pull request targets. */
  baseBranch?: string
  /** Lines the pull request adds, when the probe asked for the count. */
  additions?: number
  /** Lines it removes. */
  deletions?: number
}

/**
 * What the GitHub CLI answered about the checked-out branch's pull request.
 *
 * A branch with no pull request, a machine without `gh`, and a folder whose
 * remote is not GitHub are all ordinary answers, not failures: the client
 * keeps them as readings so no surface has to treat "unknown" as "none".
 */
export interface GitPullRequestReading {
  /** `found` only when GitHub knows a pull request for the checked-out branch. */
  status: 'found' | 'none' | 'unavailable'
  pullRequest?: GitPullRequest
  /**
   * Why there is no pull request reading: the CLI is missing, it is not signed
   * in, the remote is not GitHub, or the probe failed.
   */
  reason?: 'gh-missing' | 'not-authenticated' | 'not-github' | 'error'
  /** The CLI's own message for a failed probe. */
  error?: string
  /** When the reading was taken, in Unix milliseconds. */
  readAt: number
}

/**
 * The pull request one conversation's folder is working on.
 *
 * A sidebar row names the folder the conversation runs in, and its branch is
 * that folder's checkout. The reading is per folder so the card can point at
 * the row it describes; `status: 'none'` means the branch has no pull request
 * to show, which is the common case and not an error.
 */
export interface GitSessionPullRequestReading {
  /** The folder the reading was asked for, as the renderer named it. */
  cwd: string
  /** The branch the checkout had when the list was read. */
  branch?: string
  /** The branch the pull request came from, when one was found. */
  pullRequest?: GitPullRequest
  status: 'found' | 'none' | 'unavailable'
  reason?: 'gh-missing' | 'not-authenticated' | 'not-github' | 'error'
  /** The CLI's own message for a failed probe. */
  error?: string
}

/**
 * One pull request read from its own page, not from a folder's branch.
 *
 * A conversation can open a pull request in a repository other than the folder
 * it runs in (an agent `cd`s into a sibling checkout), so the sidebar reads
 * the page the create printed. The page is the reading's identity because a
 * failed probe has no pull request to be keyed by.
 */
export interface GitPullRequestUrlReading {
  /** The pull request page the reading was asked for. */
  url: string
  reading: GitPullRequestReading
}

/** One ref that points at a commit, as the change graph prints it. */
export interface GitCommitRef {
  /** The display name: `main`, `origin/main`, `v0.12.1` or `HEAD`. */
  name: string
  kind: 'branch' | 'head' | 'remote' | 'tag'
}

export interface GitCommit {
  /** The abbreviated object name. */
  hash: string
  /** The full object name; parents and refs are matched against it. */
  fullHash: string
  subject: string
  author: string
  /** Unix milliseconds. */
  date: number
  /** Parent object names, first parent first. */
  parents: string[]
  /** Refs pointing at this commit, in the order the graph draws them. */
  refs: GitCommitRef[]
}

export interface GitCommitResult {
  ok: boolean
  hash?: string
  error?: string
  /** Files that went into the commit. */
  files?: number
}

/** A unified diff of the working tree against HEAD. */
export interface GitPatch {
  text: string
  /** The patch (or one file in it) was too large to write whole. */
  truncated: boolean
}

/** One file of a commit, as `git show --numstat` reports it. */
export interface GitCommitFile {
  path: string
  /** The path before a rename. */
  oldPath?: string
  /** A, M, D, R or C. */
  status: string
  added: number
  removed: number
  binary: boolean
}

/** Everything the commit dialog shows when a commit is opened. */
export interface GitCommitDetail {
  hash: string
  /** The first parent, when the commit has one. */
  parentHash?: string
  subject: string
  author: string
  /** Unix milliseconds. */
  date: number
  body: string
  files: GitCommitFile[]
  /** `git show` output for the whole commit. */
  patch: string
  truncated: boolean
}

/** The two sides of one file at one commit. */
export interface GitCommitFileDiff {
  path: string
  oldText: string
  newText: string
  binary: boolean
  truncated: boolean
}

/** One local branch of the open repository. */
export interface GitBranch {
  name: string
  current: boolean
  /** Short hash of the branch tip. */
  tip?: string
  /** The subject of the tip commit. */
  subject?: string
  upstream?: string
}

/** One worktree of the open repository. */
export interface GitWorktree {
  path: string
  /** Branch checked out there, when it is not detached. */
  branch?: string
  current: boolean
  bare: boolean
}

export interface GitBranches {
  isRepo?: boolean
  current?: string
  detached: boolean
  branches: GitBranch[]
  worktrees: GitWorktree[]
}

export interface GitWorktreeResult extends GitCommitResult {
  /** Absolute path of the new worktree. */
  path?: string
  branch?: string
}

export interface GitRemoveWorktreeResult extends GitCommitResult {
  /** Saved project settings. A successful Git removal can outlive a failed settings write. */
  settings?: AppSettings
}

/* ------------------------------------------------------------------ *
 * MCP configuration
 * ------------------------------------------------------------------ */

/** One MCP server, as the configuration files describe it. */
/** One tool the last successful MCP discovery cached for a server. */
export interface McpCapabilityTool {
  name: string
  description?: string
}

/** What Pi last learned about a server's MCP surface, read from its cache. */
export interface McpServerCapabilities {
  tools: number
  resources: number
  prompts: number
  /** The first few tools, for the detail sheet; the counts cover all of them. */
  toolsList?: McpCapabilityTool[]
  /** When Pi last wrote this cache entry. */
  cachedAt?: string
  discoveryFailed?: boolean
}

export interface McpServerInfo {
  name: string
  /** Where the entry comes from. `both` means a project override of a user server. */
  scope: 'user' | 'project' | 'both'
  transport: 'stdio' | 'http' | 'unknown'
  enabled: boolean
  description?: string
  command?: string
  args?: string[]
  url?: string
  timeout?: number
  /** Names of the environment variables, never their values. */
  envKeys: string[]
  /** Names of the HTTP headers, never their values. */
  headerKeys: string[]
  /** The project entry changes only options of the user entry. */
  overrideOnly?: boolean
  /** The cached MCP surface, when Pi has connected to this server before. */
  capabilities?: McpServerCapabilities
}

/** What the MCP dialog reads; it never connects to a server. */
export interface McpConfig {
  userPath: string
  projectPath: string
  userExists: boolean
  projectExists: boolean
  /** Project configuration is present but is not loaded because trust is off. */
  projectIgnored: boolean
  servers: McpServerInfo[]
  /** Problems reading or parsing one of the files. */
  errors: string[]
}

/** A server's connection state, in Pi's own vocabulary. */
export type McpServerState =
  | 'connected'
  | 'connecting'
  | 'needs-auth'
  | 'failed'
  | 'disconnected'
  | 'closed'
  | 'disabled'
  | 'unknown'

/** One server as `pi mcp list --json` answered about it. */
export interface McpServerStatus {
  name: string
  state: McpServerState
  enabled: boolean
  /** Which config file Pi read this entry from (`global` or `project`). */
  source: 'user' | 'project' | 'unknown'
  /** The project file only overrides options of this global server. */
  override?: boolean
  /** How many tools the server offered when it connected. */
  toolCount: number
  /** The first tool names, bounded; the count covers all of them. */
  tools?: string[]
  /** The server offers resources. */
  resources?: boolean
  /** Why the server is not connected; sanitized and bounded by the main process. */
  error?: string
}

/**
 * What one `pi mcp list` run learned.
 *
 * Pi exits 1 when an enabled server is not connected, so a failed check is
 * still a reading: the report describes each server, and only `error` means
 * the command did not answer at all.
 */
export interface McpStatusReport {
  /** When the check finished (ISO 8601). */
  checkedAt: string
  servers: McpServerStatus[]
  /** Configuration problems Pi reported. */
  errors: string[]
  /** Pi's note about the run, such as a project config ignored for lack of trust. */
  note?: string
  /** The check itself did not answer; the other fields are empty. */
  error?: string
}

/**
 * The two sides of one working-tree file, for the review tab.
 *
 * The renderer turns them into a line diff with the same builder the thread
 * uses, so a review looks exactly like an inline diff.
 */
export interface GitFileDiff {
  path: string
  /** Porcelain status of the file: two letters, or `??` when untracked. */
  status: string
  untracked: boolean
  /** Content at HEAD — empty for a file that was just created. */
  oldText: string
  /** Content in the working tree — empty for a deleted file. */
  newText: string
  binary: boolean
  /** One of the sides was too large to read whole. */
  truncated: boolean
  error?: string
}

export type ThemePreference = 'dark' | 'light' | 'system'
export type AppLanguage = 'en' | 'zh-CN'
export type PermissionMode = 'ask' | 'auto' | 'full'
/**
 * A conversation's task mode. Plan explores without writing and submits its
 * plan for approval; Goal keeps working until stopped or blocked by default;
 * Swarm makes it lead a team of named workers that stay alive across turns;
 * Plugin makes it build or modify a Pi extension.
 *
 * Working modes include the `subagent` tool for delegating independent tasks.
 * Plan Mode limits tools to read-only planning, questions and plan review.
 * Computer Use is not a mode either: it is the `computerUse` setting.
 */
export const AGENT_MODES = ['default', 'goal', 'plan', 'swarm', 'plugin'] as const
export type AgentMode = (typeof AGENT_MODES)[number]

export interface GoalState {
  text: string
  status: 'active' | 'paused' | 'blocked' | 'complete'
  summary?: string
  /**
   * Active run time the goal had accumulated before the current run, in
   * milliseconds. Kept by the extension in the session, so a paused goal and a
   * goal reopened after a restart still say how long they have been worked on.
   */
  elapsedMs?: number
  /**
   * Wall-clock start of the live run segment. Absent while nothing is running;
   * `elapsedMs` plus the span from here to now is the goal's run duration.
   */
  runStartedAt?: number
}

export interface SessionTaskMode {
  mode: AgentMode
  goal?: GoalState
}

export type SubagentTaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'aborted' | 'timed_out'

/** Progress published in the subagent tool's result details. */
export interface SubagentTaskProgress {
  task: string
  /** Short display name; the tree falls back to the full briefing for old sessions. */
  label?: string
  cwd: string
  status: SubagentTaskStatus
  model?: string
  activity?: string
  toolName?: string
  /** Bounded tail of the child's live answer text while it is streaming. */
  progressText?: string
  startedAt?: number
  finishedAt?: number
  output?: string
  errorMessage?: string
  /** The child's transcript, captured from its JSON event stream. */
  messages?: AgentMessage[]
  /** True when older transcript messages were dropped to keep progress bounded. */
  messagesTruncated?: boolean
}

export interface ToolApproval {
  toolName: string
  input: Record<string, unknown>
  /** Pi's source classification; only built-in tools may use automatic approval. */
  toolSource?: string
  /** Child working directory when approval is relayed from a subagent. */
  cwd?: string
  /** Named Swarm worker requesting this approval, when relayed from Swarm. */
  workerName?: string
}

export type SidebarGroupBy = 'workspace' | 'tree' | 'flat'
export type SidebarSortBy = 'manual' | 'updated'
export type SidebarArchiveFilter = 'hidden' | 'all' | 'archived'

export const SIDEBAR_GROUP_MODES: readonly SidebarGroupBy[] = ['workspace', 'tree', 'flat']
export const SIDEBAR_SORT_MODES: readonly SidebarSortBy[] = ['manual', 'updated']
export const SIDEBAR_ARCHIVE_FILTERS: readonly SidebarArchiveFilter[] = ['hidden', 'all', 'archived']

/** The mark a working conversation wears in the sidebar. */
export type ProgressAnimation = 'dots' | 'matrix'
export const PROGRESS_ANIMATIONS: readonly ProgressAnimation[] = ['dots', 'matrix']

/**
 * How installed skills reach the model's context. See `AppSettings.skillContext`.
 */
export type SkillContextMode = 'all' | 'on-demand'

export interface AppSettings {
  workspaces: Workspace[]
  /**
   * Display order of every project row, including folders only known from
   * sessions. This is the sidebar order; selecting a project never changes it.
   */
  projectOrder?: string[]
  /** Null explicitly selects working without a project. */
  activeWorkspaceId?: string | null
  /** Session files the user pinned to the top of the sidebar. */
  pinnedSessions?: string[]
  /** Session files the user archived. They leave the sidebar and live in Settings. */
  archivedSessions?: string[]
  /**
   * Project paths the user removed from the sidebar. Conversations on disk
   * would otherwise put the folder back. A project that is opened again is
   * registered and shows up despite being listed here.
   */
  hiddenProjects?: string[]
  /** How the sidebar groups its rows; defaults to one row per workspace. */
  sidebarGroupBy?: SidebarGroupBy
  /** Manual order uses `projectOrder`; updated sorts by newest activity. */
  sidebarSortBy?: SidebarSortBy
  /** Which archived conversations the sidebar lists. */
  sidebarArchiveFilter?: SidebarArchiveFilter
  /** The conversation that was open in a project, by project path. */
  lastSessions?: Record<string, string>
  /** Absolute path to a custom `pi` executable or CLI script. */
  piPath?: string
  model?: string
  provider?: string
  thinkingLevel?: string
  /** User instructions appended to Pi's system prompt when the runtime starts. */
  customInstructions?: string
  /** Inject memories learned from earlier conversations into new sessions. */
  memoriesEnabled?: boolean
  /** Let Pi learn durable memories from finished conversations in the background. */
  memoryGeneration?: boolean
  /** Keep conversations that used MCP, web search, computer use or subagents out of memory. */
  memorySkipExternalContext?: boolean
  /** Model for memory extraction; empty uses the model of the conversation being learned from. */
  memoryModel?: string
  /** Approval policy for agent tool calls, independent of project trust. */
  permissionMode?: PermissionMode
  theme: ThemePreference
  themePreset?: string
  themeTone?: string
  accentColor?: string
  customBg?: string
  customFg?: string
  fontFamily?: string
  language: AppLanguage
  fontScale: number
  /** Show diffs side by side instead of unified. */
  diffSplit: boolean
  /** Width of the inspector panel in pixels. */
  drawerWidth: number
  /** Width of the sidebar in pixels. */
  sidebarWidth?: number
  /** Height of the terminal drawer in pixels. */
  terminalHeight?: number
  /** Automatically accept the working directory of new workspaces. */
  trustProject: boolean
  /** Send a system notification when a background turn finishes or needs input. */
  desktopNotifications?: boolean
  /** Default storage location for chats outside workspaces. */
  externalChatFolder?: string
  /** Previous custom chat folders kept available for existing conversations. */
  externalChatFolderHistory?: string[]
  /** Default location to open files and folders: 'vscode' | 'cursor' | 'windsurf' | 'system'. */
  defaultFileOpener?: string
  /**
   * Where a link in the conversation opens: 'external' (the OS default
   * browser) or 'internal' (the app's own Browser page).
   */
  urlOpenTarget?: 'external' | 'internal'
  /** Integrated terminal shell: 'powershell' | 'cmd' | 'gitbash' | 'wsl'. */
  terminalShell?: string
  /** Plain text editor mode in composer. */
  plainTextEditor?: boolean
  /** Show context window usage ring/indicator. */
  showContextUsage?: boolean
  /**
   * How installed skills reach the model. `all` is Pi's own behaviour: every
   * skill's name, description and path rides in the system prompt of every
   * conversation. `on-demand` (the default) keeps them out of the prompt and
   * gives the agent a search/load tool instead, so an unused skill costs
   * nothing. `/skill:name` works either way.
   */
  skillContext?: SkillContextMode
  /** Send shortcut key: 'enter' (Enter to send) or 'ctrlEnter' (Ctrl+Enter to send). */
  sendShortcut?: 'enter' | 'ctrlEnter'
  /**
   * Rebound app shortcuts, keyed by the id in `lib/shortcuts.ts`. A chord is
   * the display names of its keys in canonical order (`['Ctrl','Shift','P']`).
   * A value holds either a legacy single chord (`string[]`), multiple chords
   * (`string[][]`), or `[]` when explicitly unbound; an absent id keeps the
   * built-in chord.
   */
  shortcutBindings?: Record<string, string[] | string[][]>
  /**
   * Legacy delivery preference, kept so an older settings file still parses.
   * The composer no longer reads it: a prompt typed while a run is live always
   * steers that run, so there is no queue-for-the-next-turn choice to make.
   */
  followUpMode?: 'queue' | 'steer'
  /**
   * Let the agent see and operate this Windows desktop.
   * Off until the user turns it on in Settings. Plan Mode never receives it.
   */
  computerUse?: boolean
  /**
   * Let the agent drive a shipped Chrome or Edge window over the Chrome
   * DevTools Protocol. Off until the user turns it on in Settings; the
   * automation browser uses its own profile, never the reader's.
   */
  browserUse?: boolean
  /**
   * Where Browser Use runs: `app` (the right-side Browser panel, so the
   * harness and the reader see the same page), `auto` (Chrome, then Edge) or a
   * named browser.
   */
  browserUseEngine?: string
  /** Show the automation browser's window instead of running it headless. */
  browserUseVisible?: boolean
  /**
   * Start a brand-new conversation in Plan Mode. Only a session Pi has never
   * written gets the default: a resumed one keeps the mode it stored itself.
   */
  defaultPlanMode?: boolean
  /**
   * The model a spawned subagent runs on. Empty follows the conversation's own
   * model, which is how subagents behaved before this setting existed.
   */
  subagentModel?: string
  /** Provider of `subagentModel`, kept the way `model` and `provider` are kept. */
  subagentProvider?: string
  /** Reasoning effort for a spawned subagent. Empty follows the conversation. */
  subagentThinking?: string
  /** Reference a pasted picture in the message, not only attach it. */
  pasteMentions?: boolean
  /** Start completed tool groups folded under their summaries. */
  autoFoldProcess?: boolean
  /** Gather consecutive tool calls into one summary while they are running. */
  toolCallSummary?: boolean
  /** Name a new conversation from its first exchange with a throwaway model call. */
  autoTitle?: boolean
  /**
   * After a turn settles, ask a throwaway model call what the reader is likely
   * to type next and draw that as ghost text in the composer (Tab accepts it).
   * Every settled turn spends one extra model call while this is on.
   */
  promptPrediction?: boolean
  /** Check for updates in the background and download the installer when one is found. */
  automaticUpdates?: boolean
  /**
   * The release the reader asked not to be told about again.
   *
   * Codex keeps the same field beside its cached latest version
   * (`dismissed_version` in `version.json`): dismissing silences *that* release
   * only, and the next one to be published brings the notice back.
   */
  dismissedUpdateVersion?: string
  /**
   * Closing the window hides the app in the system tray instead of quitting.
   * Off leaves the close button as a quit, which is how the app behaved before
   * the switch existed.
   */
  trayPersistent?: boolean
  /**
   * Hold the display awake while Pi Desktop runs (`prevent-display-sleep`):
   * the screen never turns off and the system does not go to sleep with it.
   * Off leaves the machine to its own power plan.
   */
  keepAwake?: boolean
  /** Image generation model; empty follows the gateway default. */
  imageModel?: string
  imageSize?: string
  imageQuality?: string
  /** Workspace-relative folder for generated pictures. */
  imageOutputDir?: string
  /**
   * Terminal text size in pixels. Absent (or 0) keeps the terminal in step with
   * the appearance text size instead.
   */
  terminalFontSize?: number
  /**
   * Keep the app still even when the system allows motion. Off follows the
   * platform's own reduce-motion preference.
   */
  reduceMotion?: boolean
  /**
   * What a working conversation wears in the sidebar: the original spinner
   * or a small matrix rain. Decorative either way; reduced motion keeps the
   * spinner and drops the rain.
   */
  progressAnimation?: ProgressAnimation
}

/** Values shown to the editor before it changed a collection setting. */
export type SettingsPatchBaseline = Partial<Pick<AppSettings,
  'workspaces' | 'projectOrder' | 'pinnedSessions' | 'archivedSessions' |
  'hiddenProjects' | 'lastSessions' | 'shortcutBindings'
>>

export interface PiLaunchInfo {
  source: 'custom' | 'bundled' | 'path' | 'none'
  command?: string
  args?: string[]
  display: string
  version?: string
}

export interface AppInfo {
  version: string
  electron: string
  node: string
  platform: string
  isPackaged: boolean
  /** This Windows copy was installed with NSIS and can update in place. */
  appUpdateSupported?: boolean
  pi: PiLaunchInfo
  sessionRoot: string
  /**
   * The folder a chat with no project runs in (Pi needs a working directory).
   * It is not a project: the renderer must never group its conversations under
   * a folder, and opening one must not register it in `workspaces`.
   */
  projectlessRoot: string
  /**
   * A theme forced for this run by a development flag. It only changes what
   * is rendered; the stored setting stays as the user left it.
   */
  forcedTheme?: 'light' | 'dark' | 'system'
}

export interface AuthStatus {
  provider?: string
  ready: boolean
  state: 'ready' | 'not_ready' | 'invalid' | 'unknown'
  detail?: string
}

export interface VersionItemStatus {
  current: string
  latest?: string
  hasUpdate: boolean
  /** Size of the release installer, when the check could read it. */
  installerBytes?: number
  error?: string
}

export interface VersionCheckResult {
  app: VersionItemStatus
  piCli: VersionItemStatus
}

/**
 * The last version check that reached the network, kept on disk so a restart
 * still shows the release it found.
 */
export interface UpdateState {
  /** The application release that was found. */
  app?: VersionItemStatus
  /** The bundled Pi CLI release that was found. */
  piCli?: VersionItemStatus
  /** When the check ran. */
  checkedAt: number
}

/**
 * When each automatic version check last answered, kept across launches.
 *
 * The renderer's check schedules reset with the window, so a launch seconds
 * after the last one used to fetch everything again. These stamps seed them.
 */
export interface UpdateCheckStamps {
  /** When the app-release check last answered, in `Date.now()` milliseconds. */
  app?: number
  /** When the Pi CLI check last answered, in `Date.now()` milliseconds. */
  piCli?: number
}

/** The stages an in-app app-update operation moves through. */
export type AppUpdateProgressStage = 'downloading' | 'verifying' | 'preparing' | 'installing'

export interface AppUpdateProgress {
  version: string
  stage: AppUpdateProgressStage
  percent: number
  /** Bytes already written to the staging file. */
  transferredBytes?: number
  /** Size of the installer being downloaded. */
  totalBytes?: number
}

/** A verified installer already downloaded and waiting for a restart. */
export interface DownloadedAppUpdate {
  version: string
  /** Installer size in bytes. */
  bytes?: number
}

/** The Markdown release notes for one release, with where they came from. */
export interface ReleaseNotes {
  version: string
  markdown: string
  source: 'bundled' | 'cache' | 'remote'
}

/**
 * What the previous update attempt produced, consumed once on the next launch.
 *
 * The old app writes the attempt before it quits. A new version sees `updated`
 * and drops the progress bar; the old version coming back after a failed
 * install sees `failed` and can say the update did not finish.
 */
export type UpdateOutcome =
  | { kind: 'updated'; version: string }
  | { kind: 'failed'; fromVersion: string; targetVersion: string }

/** Progress of the bundled Pi CLI upgrade while npm is running. */
export interface PiCliUpgradeProgress {
  stage: 'preparing' | 'downloading' | 'installing'
  /** Monotonic percentage for the bar; capped below 100 until npm exits. */
  percent: number
}

export interface UpgradeResult {
  success: boolean
  version?: string
  error?: string
}

/* ------------------------------------------------------------------ *
 * Memory
 * ------------------------------------------------------------------ */

/** What a memory is about. The kind only groups the summary; all kinds are facts. */
export type MemoryKind = 'preference' | 'knowledge' | 'failure' | 'environment'

/** Global memories apply everywhere; project memories apply to one working folder. */
export type MemoryScope = 'global' | 'project'

/** A project-scoped suggestion for Goal Mode, without the prior result. */
export interface GoalExperience {
  name: string
  check: string
  problem?: string
  appliesWhen?: string
}

export interface MemoryEntry {
  id: string
  scope: MemoryScope
  kind: MemoryKind
  /** One durable fact, kept short so the injected summary stays cheap. */
  text: string
  /** Working folder for a project memory. Undefined for a global memory. */
  projectPath?: string
  projectName?: string
  goalMethod?: GoalExperience
  /** Session file this entry was learned from. */
  source?: string
  createdAt: number
  updatedAt: number
}

/** What the Memory settings page and the composer-facing state need. */
export interface MemoryState {
  /** Absolute path of the memory directory, so the UI can open it. */
  root: string
  /** The full summary markdown stored on disk (all projects). */
  summary: string
  entries: MemoryEntry[]
  /** When the memory store was last changed. */
  updatedAt?: number
  /** Sessions waiting for their background extraction. */
  pending: number
  /** True while an extraction or consolidation is running. */
  generating: boolean
  lastError?: string
}

export interface MemoryGenerateOptions {
  /** Learn from this session file. Omit to scan recent conversations. */
  sessionFile?: string
  /** How many recent conversations to scan when sessionFile is omitted. Defaults to 3. */
  limit?: number
}

export interface MemoryGenerateResult {
  ok: boolean
  /** New entries added across all sessions in this run. */
  added: number
  /** Why nothing was learned, when that is a normal outcome. */
  skipped?: string
  error?: string
}

/* ------------------------------------------------------------------ *
 * Renderer bridge
 * ------------------------------------------------------------------ */

/** A file chosen for the composer. Pictures are inlined; other files stay as paths. */
export type PickedFile =
  | { kind: 'image'; data: string; mimeType: string; path?: string }
  | { kind: 'path'; path: string }

export interface PickFilesOptions {
  /** Filter the native picker to image files (e.g. reference images in image mode). */
  imagesOnly?: boolean
}

/** Keyboard chords intercepted in a `<webview>` guest and forwarded to the host renderer. */
export type BrowserShortcutAction =
  | 'focus-address'
  | 'reload'
  | 'zoom-in'
  | 'zoom-out'
  | 'zoom-reset'
  | 'command-palette'
  | 'toggle-terminal'
  | 'open-settings'
  | 'toggle-sidebar'

/* ------------------------------------------------------------------ *
 * Browser Use (a real Chrome/Edge driven over CDP)
 * ------------------------------------------------------------------ */

export const BROWSER_USE_ENGINES = ['app', 'auto', 'chrome', 'edge'] as const
export type BrowserUseEngine = (typeof BROWSER_USE_ENGINES)[number]

export type BrowserUseState = 'stopped' | 'starting' | 'running' | 'error'

export interface BrowserUseTab {
  id: string
  title: string
  url: string
  active: boolean
}

export interface BrowserUseStatus {
  state: BrowserUseState
  /** The configured choice. */
  engine: BrowserUseEngine
  /** The target actually driving the session, once one is running. */
  browser?: 'chrome' | 'edge' | 'in-app'
  headless?: boolean
  port?: number
  tabs?: BrowserUseTab[]
  error?: string
}

/** Where an action landed inside the page, in the page's own CSS pixels. */
export interface BrowserTargetBox {
  x: number
  y: number
  width: number
  height: number
}

/**
 * One action the agent took in a managed browser, as the Browser panel draws
 * it: the name the tool used, the target that ran it, and where it landed.
 *
 * `in-app` is the page on screen in the right-hand panel — the only target this
 * hint belongs to. A Chrome or Edge window is a window of its own, so the panel
 * drops its actions instead of drawing over an unrelated page.
 */
export interface BrowserActivity {
  action: string
  browser: 'chrome' | 'edge' | 'in-app'
  /** Epoch milliseconds, so a replay of an older action cannot re-light the pane. */
  at: number
  /** The element the action touched, when it named one. */
  target?: BrowserTargetBox
}

export interface RemoteAccessDevice {
  id: string
  name: string
  pairedAt: number
}

/** How a phone reaches this desktop. */
export type RemoteAccessAddressKind = 'lan' | 'tailscale' | 'tunnel'

/**
 * One address the phone can open.
 *
 * `url` is always an origin with a trailing slash, so appending `#pair=…`
 * keeps the fragment off the path. `kind` is what the settings page labels and
 * what `/api/status` can tell a phone about its own route.
 */
export interface RemoteAccessAddress {
  url: string
  kind: RemoteAccessAddressKind
}

/** The app-managed Cloudflare quick tunnel's state. */
export interface RemoteAccessTunnelStatus {
  state: 'off' | 'starting' | 'running' | 'error'
  /** The public https origin while the tunnel is up. */
  url?: string
  error?: string
}

export interface RemoteAccessStatus {
  enabled: boolean
  /** LAN addresses, kept for callers that predate `addresses`. */
  urls: string[]
  /**
   * Every address a phone can use, most broadly reachable first: a public
   * tunnel, then Wi-Fi, then Tailscale.
   */
  addresses: RemoteAccessAddress[]
  /** One pairing URL per address; each carries the same one-time secret. */
  pairingUrls: RemoteAccessAddress[]
  pairingUrl?: string
  pairingExpiresAt?: number
  devices: RemoteAccessDevice[]
  /** The local port the server bound. */
  port?: number
  /** The fixed port the reader chose; absent means the service picks one. */
  requestedPort?: number
  /** A public origin the reader runs themselves (a tunnel of their choice). */
  publicUrl?: string
  /** Whether the app-managed tunnel is switched on, whatever its state. */
  tunnelEnabled: boolean
  /** The app-managed Cloudflare quick tunnel. */
  tunnel: RemoteAccessTunnelStatus
  error?: string
}

/** The remote access page's network controls, written as one settings patch. */
export interface RemoteAccessNetworkOptions {
  /** A fixed local port, so an installed home-screen icon keeps working; 0 picks one. */
  port?: number
  /** Public origin, e.g. `https://pi.example.com`; empty clears it. */
  publicUrl?: string
  /** Run the app-managed Cloudflare quick tunnel while remote access is on. */
  tunnel?: boolean
}

export interface RemoteWorkspace {
  id: string
  name: string
  icon?: string
  iconColor?: ProjectIconColor
}

export interface RemoteSession {
  id: string
  name?: string
  preview: string
  updatedAt: number
  messageCount: number
  model?: string
  isRunning: boolean
}

/** Closed reasoning-effort levels exposed to the mobile companion. */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const
export type ThinkingLevel = (typeof THINKING_LEVELS)[number]

/**
 * What the paired phone is told about the desktop, minus the pairing secret.
 *
 * The phone asks after pairing to show the app version and its own device row;
 * a reply that carried `RemoteAccessStatus` would hand it every pairing URL.
 */
export interface RemoteServerInfo {
  name: string
  version: string
  /** Desktop computer name (`os.hostname()`), shown above the mobile composer. */
  machineName?: string
  /** The phone that asked, not the registry: each pairing sees its own row. */
  device: RemoteAccessDevice
  /** Every paired phone, this one included. */
  pairedDevices: number
  /** How this phone reached the desktop: Wi-Fi, Tailscale, or a public tunnel. */
  network?: RemoteAccessAddressKind
  capabilities: { activity: true; rename: true }
}

/** One safe model choice exposed to the mobile companion (no secrets or endpoints). */
export interface RemoteModelOption {
  provider: string
  id: string
  /** Canonical key `provider/id`. */
  key: string
  /** Short human label for the compact mobile composer pill. */
  name: string
  reasoning: boolean
  thinkingLevels: ThinkingLevel[]
}

/** Safe model catalog and desktop defaults returned by `GET /api/models`. */
export interface RemoteModelsResponse {
  models: RemoteModelOption[]
  defaultModel: string | null
  defaultThinkingLevel: ThinkingLevel | 'default'
}

/** One conversation the phone's home screen should surface as active. */
export interface RemoteActivityRun {
  workspaceId: string
  sessionId: string
  name?: string
  preview: string
  isRunning: boolean
  waitingForDesktop: boolean
  updatedAt: number
}

/**
 * One registered project as `/api/activity` sees it. A project whose sessions
 * could not be listed is reported as empty rather than failing the whole poll.
 */
export interface RemoteWorkspaceActivity {
  id: string
  sessions: number
  running: number
  updatedAt: number | null
}

/**
 * Everything the phone's home screen shows, in one answer: the projects, their
 * conversations and what is moving. The desktop lists each project once for it,
 * where the phone used to ask three endpoints and make it list each project twice.
 */
export interface RemoteHome {
  workspaces: RemoteWorkspace[]
  /** The conversations of each project, keyed by project id. */
  sessions: Record<string, RemoteSession[]>
  /**
   * Projects whose `sessions` row is only the newest page. The phone loads the
   * full list from `/api/workspaces/:id/sessions` before it trusts its count
   * or its search, so a large library is never silently cut at the cap.
   */
  sessionsTruncated?: Record<string, boolean>
  activity: RemoteActivity
}

/** One poll of `/api/activity`: the runs in flight and the projects behind them. */
export interface RemoteActivity {
  checkedAt: number
  runs: RemoteActivityRun[]
  workspaces: RemoteWorkspaceActivity[]
}

/** The blocking extension dialog methods a paired phone can answer. */
export type RemoteDialogMethod = 'select' | 'confirm' | 'input' | 'editor'

/**
 * A blocking extension dialog forwarded to a paired phone.
 *
 * The desktop stays able to answer it too — whoever answers first wins, and
 * the phone stream is told through `remote_dialog_closed`.
 */
export interface RemoteDialogRequest {
  type: 'remote_dialog_request'
  /** Pi's own request id; the answer carries it back unchanged. */
  id: string
  method: RemoteDialogMethod
  title?: string
  message?: string
  /**
   * The extension's own option strings, unmodified: Pi resolves a select with
   * exactly the string the phone sends back.
   */
  options?: string[]
  placeholder?: string
  prefill?: string
  /**
   * What a tool approval would run, built in the main process: the tool's name
   * and, for a shell tool, its command (clipped), or a file's name for an
   * edit/write. Never the approval payload or the working directory — those
   * stay on the desktop. A command is sent as text because it is the thing the
   * reader is approving; it may name a path, and that is not a path *field*.
   */
  summary?: string
  /** Pi's own auto-answer deadline (ms); a card past it is already settled. */
  timeout?: number
}

/** Broadcast to a phone stream when its dialog was answered anywhere. */
export interface RemoteDialogClosed {
  type: 'remote_dialog_closed'
  id: string
}

/* ------------------------------------------------------------------ *
 * IM channels
 * ------------------------------------------------------------------ */

export type ImChannelKind = 'feishu' | 'wechat' | 'wecom'

/** The conversation one channel drives. The `/new` command re-binds it. */
export interface ImChannelBinding {
  /** Registered workspace the messages run in. */
  workspaceId: string
  /** Pi session id of the bound conversation. */
  sessionId: string
}

/** Which Feishu open platform hosts the app: Feishu (CN) or Lark (international). */
export type FeishuAppDomain = 'feishu' | 'lark'

/** Feishu app credentials the transport and the QR-creation flow share. */
export interface FeishuAppCredentials {
  appId: string
  appSecret: string
  /** Absent means Feishu (the default platform). */
  domain?: FeishuAppDomain
}

/**
 * Feishu credentials for a bot app in long-connection mode.
 *
 * The default onboarding is one click: `registerApp` creates the app, bot
 * capability, event subscription and permissions in a QR scan, then this
 * channel saves the returned credentials. A manually created 自建应用 can
 * still be pasted in from its developer console. Until a scan confirms (or
 * the form is filled), `appId` and `appSecret` are empty strings and the
 * channel is waiting for its QR code.
 */
export interface FeishuChannelConfig {
  appId: string
  appSecret: string
  /** Open platform brand of the app; absent means Feishu. */
  domain?: FeishuAppDomain
  /** chat_id allowlist; empty receives every chat the bot is in. */
  allowedChatIds: string[]
}

/** Progress of the Feishu QR app-creation / binding flow. */
export interface FeishuLoginStatus {
  /** offline = no app bound yet, scanning = QR waiting, online = app credentials stored. */
  login: 'offline' | 'scanning' | 'online'
  /** Verification URL the renderer draws as a QR code. */
  qrDataUrl?: string
}

/**
 * A logged-in WeChat session, persisted once the QR scan confirms. The
 * account (ilink_bot_id + bot_token) is what the adapter keeps polling and
 * replies through; losing it only means scanning the QR code again.
 */
export interface WechatBotSession {
  /** ilink_bot_id — the bot the QR login bound to this Pi. */
  accountId: string
  /** Bearer token for the ilink bot API. */
  botToken: string
  /** API base URL returned with the login confirmation. */
  baseUrl: string
  /** ilink_user_id of the WeChat account that scanned the QR code. */
  userId: string
  /** ms epoch of the login, for diagnostics only. */
  savedAt: number
}

/**
 * WeChat 微信智能机器人 (the iLink bot channel, as built by Tencent's
 * openclaw-weixin package): long-poll `getUpdates` pulls messages and
 * `sendMessage` answers them. A QR code login binds the bot, so no bridge
 * process and no public URL are needed — the same shape as the Feishu and
 * WeCom channels.
 */
export interface WechatChannelConfig {
  /** Present once the QR login confirmed; cleared by 退出登录 in settings. */
  session?: WechatBotSession
  /** ilink user ids allowed to talk to the bot; empty receives every sender. */
  allowedChatIds: string[]
}

/** Login progress of the WeChat bot channel, shown on the settings page. */
export interface WechatLoginStatus {
  /** offline = no session yet, scanning = QR being shown, verify = code needed, online = bound. */
  login: 'offline' | 'scanning' | 'verify' | 'online'
  /** QR payload URL to encode and show while `login` is `scanning`. */
  qrDataUrl?: string
  /** ilink_user_id of the bound WeChat account once logged in. */
  userId?: string
}

/**
 * WeCom 智能机器人 (AI Bot) in long-connection mode: a WebSocket to WeCom's
 * open endpoint with the bot's id and secret, so no public URL is needed —
 * the same shape as the Feishu channel. Created in 企业微信 工作台 →
 * 机器人 → 手动创建 → API 模式 → 长连接.
 */
export interface WecomChannelConfig {
  /** Bot ID of the AI Bot. */
  botId: string
  /** Secret of the AI Bot. */
  botSecret: string
  /** Chat allowlist (group chatid or single-chat userid); empty receives every chat the bot is in. */
  allowedChatIds: string[]
}

export interface ImChannelConfig {
  id: string
  kind: ImChannelKind
  enabled: boolean
  binding: ImChannelBinding
  feishu?: FeishuChannelConfig
  wechat?: WechatChannelConfig
  wecom?: WecomChannelConfig
}

/** Settings-page view of a channel. Secrets are masked, never returned. */
export interface ImChannelStatus {
  id: string
  kind: ImChannelKind
  enabled: boolean
  /** Connection lifecycle for this launch. */
  state: 'connecting' | 'connected' | 'error' | 'disabled'
  error?: string
  binding: ImChannelBinding
  /** When the last message was routed through this channel, ms epoch. */
  lastMessageAt?: number
  feishu?: {
    appId: string
    appSecretSet: boolean
    domain?: FeishuAppDomain
    login: FeishuLoginStatus['login']
    qrDataUrl?: string
    allowedChatIds: string[]
  }
  wechat?: WechatLoginStatus & {
    allowedChatIds: string[]
  }
  wecom?: {
    botId: string
    botSecretSet: boolean
    allowedChatIds: string[]
  }
}

export interface ImChannelTestResult {
  ok: boolean
  error?: string
}

/** Where one line of the storage page's numbers comes from. */
export type StorageAreaId =
  | 'conversations'
  | 'sideChats'
  | 'chats'
  | 'memories'
  | 'indexes'
  | 'updates'
  | 'cli'
  | 'logs'
  | 'state'

export interface StorageAreaPart {
  path: string
  bytes: number
  files: number
}

export interface StorageAreaReport {
  id: StorageAreaId
  bytes: number
  files: number
  paths: string[]
  /** Per-folder readings for an area that spans several roots. */
  parts?: StorageAreaPart[]
  /** The walk hit its file cap; the number is a floor, not the whole area. */
  truncated?: boolean
}

export interface StorageReport {
  areas: StorageAreaReport[]
  totalBytes: number
  /** Conversations, chats, memories and settings — the app's own user data. */
  userBytes: number
  /** Caches, updates, CLI copies and logs — safe to remove or re-fetch. */
  rebuildableBytes: number
  scannedAt: number
  truncated: boolean
}

export type StorageCleanupId = 'indexes' | 'updates' | 'cli' | 'logs'

export interface StorageCleanupResult {
  freedBytes: number
  freedFiles: number
  skipped: string[]
  report: StorageReport
}

/** A folder the storage page can open in the system file manager. */
export type StorageRevealTarget = 'userData' | 'sessions' | 'logs' | 'claude' | 'codex'

/** The other apps whose conversations can be imported. */
export type ImportSourceId = 'claude-code' | 'codex'

export interface ImportSourceSummary {
  id: ImportSourceId
  /** The folder the app scans, whether or not it exists. */
  path: string
  exists: boolean
  sessions: number
  bytes: number
  imported: number
  /** The newest source session's mtime, or null when the folder is empty. */
  latestAt: number | null
}

export interface ImportSessionInfo {
  source: ImportSourceId
  /** Opaque to the renderer: an id from the last scan, never a path. */
  id: string
  title: string
  bytes: number
  modifiedAt: number
  imported: boolean
}

export interface ImportScanResult {
  sources: ImportSourceSummary[]
  /** The newest sessions of every source, capped; the summaries carry totals. */
  sessions: ImportSessionInfo[]
  truncated: boolean
}

export interface ImportRequest {
  source: ImportSourceId
  /** Ids from `ImportScanResult.sessions`; omitted means every scanned session. */
  sessionIds?: string[]
}

export interface ImportProgress {
  source: ImportSourceId
  done: number
  total: number
  title: string
}

export type ImportSkipReason = 'already-imported' | 'no-conversation' | 'unreadable' | 'empty'

export interface ImportFailure {
  id: string
  /** The source session's own title, so a receipt names what it lost. */
  title?: string
  reason: ImportSkipReason
  detail?: string
}

export interface ImportResult {
  imported: number
  skipped: number
  /** Sessions written with a cut-down transcript because the source was long. */
  truncated: number
  failed: ImportFailure[]
  /** Pi session files this run wrote. */
  files: string[]
}

export interface SessionContextOptions {
  /**
   * Retain message records in the main process so rows can expand their full
   * sanitized JSON (`contextMessageJson`). Defaults to `true` for the Session
   * context inspector; summary-only callers such as the Context Ring popover
   * pass `false` so they skip building records and never disturb an active
   * inspector's `snapshotId`.
   */
  retainRecords?: boolean
}

export interface PiDesktopBridge {
  modelCatalog: {
    /** Supported effort levels for a configured Pi model, without starting a conversation. */
    thinkingLevels(provider: string, modelId: string): Promise<string[]>
  }
  providers: {
    list(): Promise<ProviderProfile[]>
    /** The endpoints Pi's bundled catalog ships, for starting a new provider. */
    presets(): Promise<ProviderPreset[]>
    /** The models Pi's catalog lists for one preset endpoint. */
    presetModels(preset: ProviderPreset): Promise<ProviderModel[]>
    /** Effective API key for one provider. Empty when there is nothing literal to show. */
    savedKey(id: string): Promise<string>
    models(connection: ProviderConnection): Promise<ProviderModel[]>
    probe(connection: ProviderConnection, modelId?: string): Promise<ProviderProbeResult>
    save(input: SaveProviderInput, sessionKey?: string): Promise<{ provider: ProviderProfile; settings: AppSettings; applied: boolean; applyError?: string }>
    remove(id: string): Promise<{ settings: AppSettings }>
  }
  app: {
    info(options?: { includePiVersion?: boolean }): Promise<AppInfo>
    /**
     * A measurement harness marks a point in the main process's IPC trace
     * (`PI_DESKTOP_IPC_TRACE=1`); with the trace off it answers `null`.
     */
    traceMark(): Promise<null>
    /** Let the main process show the window after the initial UI is ready. */
    startupReady(): void
    /**
     * Sync the native window controls with the current theme. `colors` carries
     * the chrome background and glyph colour the renderer actually resolved, so
     * a custom background keeps the control strip on the same colour as the
     * menu bar instead of drifting back to a hard-coded default.
     */
    setTheme(theme: 'dark' | 'light', colors?: { color: string; symbolColor: string }): Promise<void>
    /**
     * Gate the native close button while a full-window layer (a modal or
     * lightbox) covers the app: those layers wait on an answer, and closing the
     * window behind the scrim would hide the only surface that can give it.
     *
     * Minimize and maximize stay live — moving the window aside never abandons
     * a dialog, and greying them out is what made a settings page impossible to
     * minimize.
     */
    setWindowClosable(closable: boolean): Promise<void>
    /** Run a native Chromium edit command against the focused renderer target. */
    editCommand(command: AppEditCommand): Promise<void>
    /** Query the font families installed on the operating system. */
    getSystemFonts(): Promise<string[]>
    /**
     * The platform's colour emoji font as bytes, so the renderer can register
     * it with the FontFace API even where the OS font registry has no path.
     */
    emojiFont(): Promise<Uint8Array | null>
    /** Check for updates for the application and Pi CLI. */
    checkUpdate(): Promise<VersionCheckResult>
    /**
     * The application release on its own.
     *
     * The automatic schedule asks this one, because it runs about once an hour:
     * it is a single GitHub read, while `checkUpdate` also spawns the bundled CLI
     * to read its version and reads the registry for it. The CLI is checked on
     * its own, slower schedule (`checkPiCliUpdate`), so a frequent check for the
     * app release must not pay for the agent as well. The manual entries — Help →
     * Check for updates, the About page — still use `checkUpdate`, which answers
     * both questions at once.
     */
    checkAppUpdate(): Promise<VersionItemStatus>
    /**
     * The bundled Pi CLI's version on its own.
     *
     * The CLI is the agent the app drives, so its version is checked whatever
     * the reader decided about automatic app updates; a packaged build answers
     * from the app's own files without touching the network.
     */
    checkPiCliUpdate(): Promise<VersionItemStatus>
    /** The last check that reached the network, kept across restarts. */
    updateState(): Promise<UpdateState | null>
    /** When each automatic check last answered, kept across launches. */
    updateCheckStamps(): Promise<UpdateCheckStamps>
    /** The release notes for one version, defaulting to the running version. */
    releaseNotes(version?: string): Promise<ReleaseNotes | null>
    /** The outcome of the update attempt the previous launch started, read once. */
    updateOutcome(): Promise<UpdateOutcome | null>
    /**
     * Download and verify an app release without restarting. The installer
     * stays on disk, so a restart can offer it again.
     */
    downloadUpdate(version: string): Promise<UpgradeResult>
    /** The installer already downloaded and waiting for a restart, if any. */
    downloadedUpdate(): Promise<DownloadedAppUpdate | null>
    /** Download (unless already downloaded) a verified app release and restart through the Windows installer. */
    installAppUpdate(version: string): Promise<UpgradeResult>
    onAppUpdateProgress(handler: (progress: AppUpdateProgress) => void): () => void
    /** Upgrade the bundled Pi CLI: in place in a checkout, into the app's data folder in an installed build. */
    upgradePiCli(): Promise<UpgradeResult>
    /** Progress of the running Pi CLI upgrade. */
    onPiCliUpgradeProgress(handler: (progress: PiCliUpgradeProgress) => void): () => void
    /** Open the latest Pi Desktop release page for a manual update. */
    openReleasePage(): Promise<UpgradeResult>
    /**
     * The reader opened a desktop notification or submitted an inline reply.
     * The event names the conversation that raised the notification.
     */
    onNotificationOpen(handler: (payload: { sessionKey: string; reply?: string }) => void): () => void
    /** The reader picked an item from the native application menu (macOS). */
    onMenuAction(handler: (action: AppMenuAction) => void): () => void
  }
  tray: {
    /** Publish the conversations the right-click menu should list (renderer → main). */
    setConversations(conversations: TrayConversation[]): void
    /** The reader picked a conversation in the tray menu (main → renderer). */
    onOpenConversation(handler: (payload: { key: string }) => void): () => void
  }
  /** Bridge used only by the frameless tray popup window. */
  trayPopup: {
    /** Fetch the current list once; the popup loads fresh on every open. */
    getState(): Promise<TrayPopupState>
    /** Live updates while the popup is open. */
    onState(handler: (state: TrayPopupState) => void): () => void
    /** Report rendered height so the main process can size the frameless window. */
    setHeight(height: number): void
    /** Actions the popup's rows trigger. */
    openConversation(key: string): void
    showWindow(): void
    quit(): void
    /** The popup should close (e.g. Escape). */
    close(): void
  }
  dialog: {
    pickDirectory(defaultPath?: string): Promise<string | null>
    /** Pick the Pi CLI executable or script for the `piPath` setting. */
    pickPiCli(defaultPath?: string): Promise<string | null>
    /** One dialog for every file. Pictures come back inline; other files as paths. */
    pickFiles(defaultPath?: string, imageBudgetBytes?: number, options?: PickFilesOptions): Promise<PickedFile[]>
  }
  browserUse: {
    /** The managed automation browser's current state. */
    status(): Promise<BrowserUseStatus>
    /** Start the browser (or reuse the running one) and answer its state. */
    launch(): Promise<BrowserUseStatus>
    /** Stop the managed browser and answer the stopped state. */
    stop(): Promise<BrowserUseStatus>
    /** Main asks the shell to reveal its Browser page at this URL. */
    onOpenPanel(handler: (payload: { url: string }) => void): () => void
  }
  settings: {
    get(): Promise<AppSettings>
    patch(patch: Partial<AppSettings>, baseline?: SettingsPatchBaseline): Promise<AppSettings>
    /** Which conversation was open in a project; written behind a short delay. */
    rememberSession(workspacePath: string, file: string): Promise<AppSettings>
  }
  remote: {
    status(): Promise<RemoteAccessStatus>
    setEnabled(enabled: boolean): Promise<RemoteAccessStatus>
    /** Port, public origin and the app-managed tunnel, written together. */
    configure(options: RemoteAccessNetworkOptions): Promise<RemoteAccessStatus>
    newPairing(): Promise<RemoteAccessStatus>
    revokeDevice(id: string): Promise<RemoteAccessStatus>
  }
  imChannels: {
    /** Channel list with secrets masked. */
    status(): Promise<ImChannelStatus[]>
    /**
     * Create or update one channel. An empty `appSecret` / `botSecret` keeps
     * the stored one, so the settings page never needs a secret back for an
     * unchanged credential. The WeChat session is never sent: it belongs to
     * the adapter's QR login.
     */
    save(config: ImChannelConfig): Promise<ImChannelStatus[]>
    remove(id: string): Promise<ImChannelStatus[]>
    /** Round-trip a test message through the channel's own transport. */
    test(id: string): Promise<ImChannelTestResult>
    /** Hand the phone's verification code to a waiting WeChat QR login. */
    wechatLoginCode(id: string, code: string): Promise<ImChannelStatus[]>
    /** Drop the stored WeChat session; the channel restarts into the QR flow. */
    wechatLogout(id: string): Promise<ImChannelStatus[]>
    /** Mint a fresh QR code for a Feishu bot that has no app bound yet. */
    feishuRefreshQr(id: string): Promise<ImChannelStatus[]>
    /** Fires after any channel config or connection-state change. */
    onChanged(handler: (channels: ImChannelStatus[]) => void): () => void
  }
  scheduledTasks: {
    list(): Promise<ScheduledTask[]>
    create(input: ScheduledTaskInput): Promise<ScheduledTask[]>
    update(id: string, input: ScheduledTaskInput): Promise<ScheduledTask[]>
    setEnabled(id: string, enabled: boolean): Promise<ScheduledTask[]>
    remove(id: string): Promise<ScheduledTask[]>
    runNow(id: string): Promise<ScheduledTask[]>
    /** Stop the run a task is doing now; the schedule itself is left alone. */
    stopRun(id: string): Promise<boolean>
    onChanged(handler: (tasks: ScheduledTask[]) => void): () => void
  }
  memory: {
    /** Stored memories, the injected summary and background status. */
    get(): Promise<MemoryState>
    /** Delete one memory entry. */
    remove(id: string): Promise<MemoryState>
    /** Delete every memory entry and the per-session learning ledger. */
    clear(): Promise<MemoryState>
    /** Learn from one session, or from the most recent unprocessed sessions. */
    generate(options?: MemoryGenerateOptions): Promise<MemoryGenerateResult>
    /** Open the memory folder in the system file manager. */
    openFolder(): Promise<void>
    /** Fires after a background extraction or a manual change. */
    onChanged(handler: (state: MemoryState) => void): () => void
  }
  storage: {
    /** What the app keeps on disk, grouped by area. */
    report(): Promise<StorageReport>
    /** Remove one rebuildable area and answer with a fresh report. */
    cleanup(id: StorageCleanupId): Promise<StorageCleanupResult>
    /** Open one known folder in the system file manager. */
    reveal(target: StorageRevealTarget): Promise<void>
    /** Look for conversations in Claude Code and Codex. */
    scanSources(): Promise<ImportScanResult>
    /** Import scanned conversations as Pi sessions. */
    importSessions(request: ImportRequest): Promise<ImportResult>
    /** One line per processed source session while an import runs. */
    onImportProgress(handler: (progress: ImportProgress) => void): () => void
  }
  workspaces: {
    pick(): Promise<Workspace | null>
    remove(id?: string, hiddenPath?: string): Promise<AppSettings>
    /** Register a project by path and make it the active one. */
    add(path: string): Promise<{ workspace: Workspace; settings: AppSettings }>
  }
  sessions: {
    /**
     * The conversation list.
     *
     * `options.changed` names the session files the caller knows changed (the
     * one a turn just settled in). It lets the main process answer from the
     * listing it already holds instead of walking the whole library; omit it
     * for a full read.
     */
    list(
      cwd?: string,
      options?: { changed?: string[]; delta?: boolean }
    ): Promise<SessionMeta[] | SessionListDelta>
    exportHtml(sessionKey: string): Promise<SessionExportResult>
    /** Write a Markdown export the renderer built from its transcript. */
    exportMarkdown(sessionKey: string, markdown: string): Promise<SessionExportResult>
    /** Move a session file to the OS trash. Returns false when it fails. */
    remove(file: string): Promise<boolean>
    /** Active-branch messages and whether disk history was bounded. Does not start Pi. */
    hydrate(file: string, scope?: 'branch' | 'side'): Promise<SessionHydrationResult>
    context(sessionKey: string, options?: SessionContextOptions): Promise<SessionContextSnapshot>
    contextMessageJson(snapshotId: string, index: number): Promise<string>
    releaseContext(snapshotId: string): Promise<void>
    /**
     * Tool rows' full output, for a hydrated conversation whose bridge copy kept
     * previews.
     *
     * The rows of one conversation that open together are read in one scan; the
     * answer is keyed by tool-call id and omits the ids the file does not hold.
     * Both text and details are bounded in the main process; `totalChars` says
     * how long the recorded result actually is, so the panel can say when it is
     * showing all of it.
     */
    toolOutputs(
      file: string,
      toolCallIds: string[]
    ): Promise<Record<string, { text: string; totalChars: number; details?: unknown }>>
    /** Name a conversation. A hot one is renamed in its own process. */
    rename(file: string, name: string): Promise<boolean>
    /** Search conversation text on disk within the sidebar's archive filter. */
    search(query: string, limit?: number): Promise<SessionSearchHit[]>
    /** Aggregate token consumption and conversation records across all sessions. */
    usageStats(): Promise<AggregatedUsageStats>
    /** A conversation was renamed in the main process (auto-title, hot or cold). */
    onChanged(handler: (change: SessionNameChange) => void): () => void
  }
  predictions: {
    /**
     * One throwaway model call guessing the reader's next prompt after a turn
     * settled. Answers `null` when the setting is off, the file cannot be read
     * or the model produced nothing usable — a failed guess is never UI.
     */
    suggest(sessionFile: string): Promise<string | null>
  }
  sessionTiming: {
    /**
     * The shared timing store's records, keyed by session key.
     *
     * `localStorage` is scoped to the page's origin, so the dev server and the
     * built app cannot see each other's client-observed samples; this store is
     * their union. On the first dev-server launch it also carries the raw
     * records the built app saved under `file://`, for the renderer to fold.
     *
     * The version is the caller's `MODEL_TIMING_VERSION`: a union written under
     * another measurement boundary is started over rather than merged.
     */
    read(modelTimingVersion?: number): Promise<SessionTimingReadResult>
    /** Merge samples or a backfill, and move/forget whole conversations. */
    apply(batch: SessionTimingBatch): Promise<void>
  }
  terminal: {
    /** Start a real PTY shell for the open workspace. */
    create(options: TerminalCreateOptions): Promise<TerminalSessionInfo>
    write(id: string, data: string): Promise<boolean>
    resize(id: string, cols: number, rows: number): Promise<void>
    kill(id: string): Promise<void>
    acknowledgeOutput(id: string, sequence: number): void
    onData(handler: (payload: TerminalDataPayload) => void): () => void
    onExit(handler: (payload: TerminalExitPayload) => void): () => void
  }
  runtime: {
    start(options: RuntimeStartOptions): Promise<{ ok: boolean; error?: string }>
    /** Start Pi for one conversation if it is not already running. */
    ensure(options: RuntimeEnsureOptions): Promise<{ ok: boolean; error?: string }>
    /** null means no prompt was submitted and the normal startup path is required. */
    promptPrewarmed(sessionKey: string, cwd: string, message: string, kind: 'steer' | 'followUp'): Promise<{
      disposition?: string
      cancelled?: boolean
    } | null>
    /** Discover Skills for a cold composer without starting its conversation runtime. */
    listSkillCommands(): Promise<PiCommand[]>
    /** True when that conversation has a live process. */
    has(sessionKey: string): Promise<boolean>
    stop(sessionKey: string): Promise<void>
    /** Stop every process whose cwd is this workspace. */
    stopCwd(cwd: string): Promise<void>
    request<T = unknown>(
      command: string,
      payload?: Record<string, unknown>,
      timeoutMs?: number,
      trace?: RpcTraceHint,
      sessionKey?: string
    ): Promise<T>
    /** Answer a blocking extension dialog so the agent can continue. */
    respondUi(id: string, response: ExtensionUiResponse, sessionKey?: string): Promise<void>
    onEvent(handler: (event: RuntimeEvent) => void): () => void
    onStatus(handler: (status: RuntimeStatusEvent) => void): () => void
    onRekey(handler: (change: RuntimeRekey) => void): () => void
    onStderr?(handler: (payload: RuntimeStderrPayload | string) => void): () => void
    onQueue?(handler: (event: RuntimeQueueEvent) => void): () => void
  }
  auth: {
    check(provider?: string): Promise<AuthStatus>
  }
  mcp: {
    /** The MCP servers the configuration files describe for the open project. */
    read(): Promise<McpConfig>
    setEnabled(name: string, enabled: boolean): Promise<MarketplaceActionResult>
    remove(name: string): Promise<MarketplaceActionResult>
    /** Connect to every enabled server once and report what Pi saw. */
    checkStatus(): Promise<McpStatusReport>
  }
  hooks: {
    /** The commands this installation runs on Pi events. */
    read(): Promise<HookConfig>
    /** Validate and replace the whole list; returns what was written. */
    save(hooks: HookRule[]): Promise<HookConfig>
  }
  marketplace: {
    /** Curated GitHub snapshot, with a cached refresh layered on top when one exists. */
    list(): Promise<MarketplaceSnapshot>
    /** Query the package catalog (npm's `pi-package` gallery). */
    piCatalog(query?: PiCatalogQuery): Promise<PiCatalogPage>
    /**
     * Packages this build ships in `plugins/`, as marketplace cards.
     *
     * They are ordinary Pi packages that nothing publishes to npm, so the shop
     * cannot list them; the page shows them beside the catalog and installs one
     * by its id, never by a path it supplied.
     */
    localPackages(): Promise<MarketplaceEntry[]>
    /**
     * What npm publishes about one package, beyond its catalog card: version,
     * licence, weekly downloads, keywords, maintainers, README and the entries
     * its `pi` manifest declares. `null` when the package is unknown or the
     * registry could not answer.
     */
    piPackageDetails(name: string): Promise<MarketplacePackageDetails | null>
    /**
     * Whether a package's own finish step is already done: an API key saved in
     * the CLI's credential store, or an MCP server present in Pi's config.
     */
    setupStatus(id: string): Promise<MarketplaceSetupStatus>
    /**
     * Run that step. An API key travels to the CLI on stdin; an MCP server is
     * registered with `pi mcp add`. The id must have come from the local scan.
     */
    runSetup(id: string, input: MarketplaceSetupInput): Promise<MarketplaceSetupResult>
    /** Query GitHub for current star counts and merge them into the snapshot. */
    refresh(): Promise<MarketplaceSnapshot>
    /**
     * Match keys of packages already installed in Pi: every installed package's
     * canonical source (`npm:<name>`, `git:github.com/<owner>/<repo>`), npm
     * package name and `owner/repo` path. A catalog card matches any of them.
     */
    installed(): Promise<string[]>
    /** Install one entry through `pi install`; `id` must exist in the snapshot. */
    install(id: string, runId?: string): Promise<MarketplaceInstallResult>
    /** Install an arbitrary npm package by name through `pi install npm:<name>`. */
    installNpm(packageName: string, runId?: string): Promise<MarketplaceInstallResult>
    /**
     * Open a package this build ships (a `local:` id) in the file manager.
     * The id is resolved through the same scan `install` uses, so the renderer
     * never names a folder the scan did not produce.
     */
    openPackageFolder(id: string): Promise<MarketplaceActionResult>
    /**
     * Live output of the install that carries this `runId`.
     *
     * An install runs for as long as `pi install` needs; without these lines the
     * dialog could only show a spinner that looks like a frozen window.
     */
    onInstallProgress(handler: (progress: MarketplaceInstallProgress) => void): () => void
    /** Installed packages that can be switched or removed. */
    managed(): Promise<ManagedPackage[]>
    /**
     * Switch one row of the management list.
     *
     * A package is switched through its `packages` declaration; a locally
     * discovered skill or extension through Pi's exact `-path`/`+path` resource
     * filter in the settings of its scope. The row's id decides which, so the
     * renderer does not have to know.
     */
    setPackageEnabled(id: string, enabled: boolean): Promise<MarketplaceActionResult>
    removePackage(id: string): Promise<MarketplaceActionResult>
    /** Create a local plugin or skill scaffold under the Pi agent directory. */
    createResource(input: CreateResourceInput): Promise<MarketplaceActionResult>
    /** Import and install a GitHub repository as a Pi package. */
    installGitRepository(repository: string, runId?: string): Promise<MarketplaceInstallResult>
  }
  git: {
    /**
     * Branch, ahead/behind and the working tree of the open workspace.
     *
     * `counts: false` skips the second git process that fills each file's ±
     * line counts and answers `countsPending`; `lineCounts` fills them in when a
     * panel shows them.
     */
    status(expectedRoot?: string, options?: { counts?: boolean }): Promise<GitStatus>
    /** The ± line counts of the working tree, keyed by repo-relative path. */
    lineCounts(expectedRoot?: string): Promise<Record<string, { added: number; removed: number }>>
    log(limit?: number, expectedRoot?: string): Promise<GitCommit[]>
    /**
     * Every ref's history, newest first, for the change graph: full hashes,
     * parents and the refs pointing at each commit.
     */
    changeGraph(limit?: number, expectedRoot?: string): Promise<GitCommit[]>
    /**
     * Commit the staged files, or — with `includeUnstaged` — stage everything
     * first and commit the whole working tree.
     */
    commit(message: string, includeUnstaged: boolean, expectedRoot: string): Promise<GitCommitResult>
    /** Both sides of one working-tree file, for the review tab. */
    fileDiff(file: string, expectedRoot?: string): Promise<GitFileDiff>
    /** Unified patch of the whole working tree, or of one file. */
    patch(file?: string, expectedRoot?: string): Promise<GitPatch>
    /** Metadata and file list of one commit (patch loaded lazily on copy). */
    commitDetail(hash: string, expectedRoot?: string): Promise<GitCommitDetail | null>
    /** Unified patch of one commit, loaded on demand for copying. */
    commitPatch(hash: string, expectedRoot?: string): Promise<GitPatch | null>
    /** Both sides of one file as they were in one commit. */
    commitFileDiff(hash: string, file: string, expectedRoot?: string): Promise<GitCommitFileDiff | null>
    /** Both sides of one file between a commit and the file on disk. */
    commitWorktreeDiff(hash: string, file: string): Promise<GitCommitFileDiff | null>
    /** Apply a unified patch to the working tree, optionally in reverse. */
    applyPatch(patch: string, reverse: boolean, expectedRoot: string): Promise<GitCommitResult>
    undoTurn(edits: TurnUndoEdit[], expectedRoot: string, revision?: string): Promise<TurnUndoPreview>
    /** Local branches and worktrees of the open repository. */
    branches(expectedRoot?: string): Promise<GitBranches>
    /**
     * The pull request GitHub has for the checked-out branch, read through the
     * GitHub CLI. A missing CLI, a missing sign-in or a non-GitHub remote is a
     * reading, never a thrown error. `branch` is the branch the renderer saw:
     * it keys a probe that is already in flight and rejects an answer whose
     * head branch is not the one that was asked for. The CLI resolves the real
     * branch itself.
     */
    pullRequest(expectedRoot?: string, branch?: string): Promise<GitPullRequestReading>
    /**
     * The pull request every folder named in `cwds` is working on, one reading
     * per folder. This is the sidebar's read: a row names its conversation's
     * folder, not the project on screen, so the probe runs in that folder and
     * asks about the branch checked out there.
     */
    sessionPullRequests(cwds: string[]): Promise<GitSessionPullRequestReading[]>
    /**
     * Read pull requests by their own pages. A conversation can open one in a
     * repository other than its own folder, so the sidebar reads the page a
     * `gh pr create` printed rather than asking a folder's branch.
     */
    pullRequestsByUrl(urls: string[]): Promise<GitPullRequestUrlReading[]>
    switchBranch(name: string, expectedRoot: string): Promise<GitCommitResult>
    createBranch(name: string, checkout: boolean, expectedRoot: string): Promise<GitCommitResult>
    /** Add a worktree, creating its branch when `createBranch` is set. */
    addWorktree(
      path: string,
      branch: string,
      createBranch: boolean,
      expectedRoot: string
    ): Promise<GitWorktreeResult>
    /** Remove a registered worktree that is not the one that is open. */
    removeWorktree(path: string, expectedRoot: string): Promise<GitRemoveWorktreeResult>
    /** Discard the working-tree changes of a tracked file. */
    revertFile(file: string, expectedRoot: string): Promise<GitCommitResult>
    /** Move one file into (or out of) the index. */
    stageFile(file: string, expectedRoot: string): Promise<GitCommitResult>
    unstageFile(file: string, expectedRoot: string): Promise<GitCommitResult>
    stageAll(expectedRoot: string): Promise<GitCommitResult>
    unstageAll(expectedRoot: string): Promise<GitCommitResult>
    /** Push the current branch to its upstream remote. */
    push(expectedRoot: string): Promise<GitCommitResult>
    /** Pull changes from the upstream remote into the current branch. */
    pull(expectedRoot: string): Promise<GitCommitResult>
  }
  shell: {
    /** Data URLs of the installed editors' and shells' own icons. */
    nativeIcons(): Promise<Record<string, string>>
    openPath(target: string): Promise<string>
    openInExplorer(target: string): Promise<string>
    openExternal(url: string): Promise<void>
  }
  fs: {
    /** List a directory inside the open workspace. */
    list(dir: string): Promise<FileListResult>
    /**
     * Read a text file for the viewer, or say why it cannot be read.
     *
     * A file the conversation named may live outside the project (a script
     * Pi wrote under the user's home or a temp folder); the workspace door and
     * the external door both answer here. The failure is a reason rather than
     * a bare `null` so the page can say which one it is — a file that is gone
     * and a file the gates refuse are not the same reading.
     */
    read(file: string): Promise<FileReadResult>
    /**
     * The size on disk of the file a viewer names, through the same doors as
     * `read` and without the bytes. `null` when the gate refuses it.
     */
    fileSize(file: string): Promise<number | null>
    /**
     * The address an HTML file is previewed from: a document of the app's own
     * `pi-preview:` scheme, read through the same doors as `read`.
     *
     * A preview cannot be an `<iframe srcdoc>` frame — a local-scheme document
     * inherits the embedding page's CSP, and this app's `script-src 'self'`
     * blocks every inline script a previewed page has, so the page paints and
     * does nothing. `null` when the file is not an HTML document or the gate
     * refuses it.
     */
    previewUrl(file: string): Promise<string | null>
    /**
     * Open a file the viewer is showing with the app's default file opener
     * (the configured editor, or the OS association for a document or a
     * picture). Answers `''` or the reason it could not be opened; the path
     * passes the same gate as `read`.
     */
    openWithDefaultApp(file: string): Promise<string>
    /** Find files inside the open workspace whose name contains the query. */
    search(query: string, limit?: number, scope?: FileSearchScope): Promise<FileSearchResult>
    /** Find text inside the files of the open workspace. */
    searchText(query: string, limit?: number): Promise<TextSearchResult>
    /** Pictures found in one bounded walk of the open workspace. */
    listImages(): Promise<ImageListResult>
    /** Show a file in the file manager of the operating system. */
    reveal(file: string): Promise<void>
    /**
     * Write a picture to the conversation's `cwd` captured at paste time, or
     * to the projectless chats folder when `cwd` is empty. `root` is the folder
     * and `path` the file written. On `null`, the composer keeps the picture
     * as an attachment only.
     */
    savePastedImage(
      data: string,
      mimeType: string,
      cwd: string
    ): Promise<{ path: string; root: string } | null>
    /** Write a picture the model produced to a file the user picks. */
    saveImage(data: string, mimeType: string): Promise<string | null>
    /** Resolve the filesystem path of a dropped File object. */
    pathForFile(file: File): string
    /** A picture of the open project as a data URL, for the image viewer. */
    readImageDataUrl(file: string, maxBytes?: number): Promise<string | null>
  },
  images: {
    generate(request: ImageGenerationRequest): Promise<GeneratedImage[]>
  }
  sideChat: {
    resolve(parentSessionKey: string, cwd: string): Promise<SideChatStateSnapshot>
    stagePrompt(input: SideChatStagePromptInput): Promise<void>
    clear(parentSessionKey: string, cwd: string): Promise<SideChatStateSnapshot>
    stopForParent(parentSessionKey: string): Promise<void>
  }
  browser: {
    /** Chords forwarded from a focused `<webview>` guest by the main process. */
    onShortcut(handler: (action: BrowserShortcutAction) => void): () => void
    /** One action the agent took, for the Browser pane's own presence hint. */
    onActivity(handler: (activity: BrowserActivity) => void): () => void
  }
}

export interface FileEntry {
  name: string
  path: string
  kind: 'file' | 'directory'
  size?: number
}

export interface ImageListResult {
  entries: FileEntry[]
  /** True when result, depth or scan limits may have omitted more pictures. */
  truncated: boolean
}

export interface FileListResult {
  entries: FileEntry[]
  /** True when limits or a read error may have omitted directory entries. */
  truncated: boolean
}

export interface FileSearchResult {
  entries: FileEntry[]
  /** True when the result, depth, or scan limit may have omitted matching files. */
  truncated: boolean
}

export type FileSearchScope = 'composer-mention' | 'side-composer-mention' | 'file-tree'

export interface FileContent {
  path: string
  content: string
  truncated: boolean
  /** Size of the file on disk, in bytes. */
  size?: number
  language: string
}

/**
 * Why the Files viewer could not read a file.
 *
 * - `missing`: nothing exists at the path, or it was deleted after it was listed;
 * - `folder`: the path is a directory (a link to one, or a row that turned out
 *   not to be a file);
 * - `blocked`: the path exists but a gate refuses it (a credential store, a
 *   link that escapes the project, a device or UNC path);
 * - `unreadable`: opening or reading failed for any other reason.
 */
export type FileReadFailure = 'missing' | 'folder' | 'blocked' | 'unreadable'

/** The Files viewer's answer: the file, or the reason there is none. */
export type FileReadResult = { ok: true; file: FileContent } | { ok: false; reason: FileReadFailure }

/**
 * One match of a text search inside the files of a project.
 *
 * `matchStart` and `matchLength` point into `preview`, not into the file, so
 * the renderer can highlight the match without reading the line again.
 */
export interface TextSearchHit {
  /** Absolute path of the file. */
  path: string
  /** 1-based line of the match in the file. */
  line: number
  /** 1-based column of the match in that line. */
  column: number
  /** The line around the match, trimmed and shortened to fit one row. */
  preview: string
  matchStart: number
  matchLength: number
}

export interface TextSearchResult {
  hits: TextSearchHit[]
  /** True when the result, depth, file-count, or byte limit may have omitted matches. */
  truncated: boolean
}

/**
 * Who asked the runtime to start or to send a command.
 *
 * This never reaches Pi. It exists so a development trace can tell a sidebar
 * click from a prompt, a project switch, or a restore without recording the
 * message that was sent.
 */
export interface RpcTraceHint {
  sourceAction: string
  /**
   * Desktop UI identity for the view that issued the command.
   * Today that is the JSONL path (`activeSessionFile`), not Pi's `sessionId`.
   */
  uiSessionId?: string
}

export interface RuntimeStartOptions {
  /** Empty uses the app's working directory for chats without a project. */
  cwd: string
  /** Resume a specific session file instead of starting a new one. */
  sessionFile?: string
  /** Process role (`'main'` default; `'side'` starts a parallel Side Chat with main-context inspection tools). */
  role?: SessionRuntimeRole
  /** Bound parent Main conversation key (`draft:…` or `.jsonl`) when `role === 'side'`. */
  parentSessionKey?: string
  model?: string
  thinkingLevel?: string
  /** App-level instructions appended to the system prompt for this process. */
  customInstructions?: string
  /**
   * The task mode a brand-new conversation starts in. Absent follows the saved
   * "start new chats in Plan Mode" default; a resumed conversation keeps the
   * mode its own entries recorded.
   */
  defaultAgentMode?: AgentMode
  /** Diagnostic only. Stripped before the process is spawned. */
  trace?: RpcTraceHint
}

/** Start the process for one conversation. Does not stop any other conversation. */
export interface RuntimeEnsureOptions extends RuntimeStartOptions {
  /** JSONL path, or `draft:…` until Pi has written a file. */
  sessionKey: string
  /** True for speculative prewarms so active/used sessions take LRU priority over idle prewarms. */
  prewarm?: boolean
}

export interface RuntimeStatus {
  phase: 'stopped' | 'starting' | 'ready' | 'error'
  cwd?: string
  error?: string
  sessionFile?: string
  sessionId?: string
}

/* ------------------------------------------------------------------ *
 * Terminal (real PTY)
 * ------------------------------------------------------------------ */

export const MAX_TERMINAL_SESSIONS = 12

export interface TerminalCreateOptions {
  cols: number
  rows: number
  /** The working directory. Omit to use the open workspace, or pass '' for projectless. */
  cwd?: string
  /** A terminalShell setting value: powershell, cmd, gitbash or wsl. */
  shell?: string
}

export interface TerminalSessionInfo {
  id: string
  pid: number
  shell: string
  cwd: string
}

export interface TerminalDataPayload {
  id: string
  data: string
  sequence: number
}

export interface TerminalExitPayload {
  id: string
  exitCode: number
  signal?: number
}
