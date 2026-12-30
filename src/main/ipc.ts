import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { languageForFilePath } from '@shared/file-languages'
import { archiveSessionKey } from '@shared/session-archive'
import {
  MAX_COMPOSER_IMAGE_BYTES,
  MAX_IMAGE_DATA_BYTES,
  MAX_SEARCH_QUERY_LENGTH,
  isSideSessionKey,
  mintSideDraftKey
} from '@shared/types'
import { decodeBoundedTextBuffer } from './text-decode'
import { contextMessageRecords, contextSnapshot } from './session-context'
import { randomUUID } from 'node:crypto'
import { constants, existsSync, mkdirSync, type Dirent, type Stats } from 'node:fs'
import { lstat, mkdtemp, open, opendir, readlink, realpath, rename, rmdir, stat, unlink, writeFile, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import type {
  AgentMessage,
  SessionContextOptions,
  SessionContextSnapshot,
  SessionExportResult,
  SessionHydrationResult,
  SessionMeta,
  AppEditCommand,
  AppInfo,
  AppUpdateProgress,
  AppSettings,
  BrowserUseStatus,
  DownloadedAppUpdate,
  ExtensionUiResponse,
  FileContent,
  FileEntry,
  FileListResult,
  FileReadFailure,
  FileReadResult,
  FileSearchResult,
  FileSearchScope,
  GitCommitResult,
  GitRemoveWorktreeResult,
  ImageGenerationRequest,
  ImageListResult,
  ImChannelConfig,
  ImChannelStatus,
  ImportRequest,
  MemoryGenerateOptions,
  MemoryState,
  PickFilesOptions,
  PickedFile,
  PiCommand,
  PiEvent,
  PiCatalogQuery,
  PiCliUpgradeProgress,
  RuntimeEnsureOptions,
  RuntimeEvent,
  RuntimeQueueEvent,
  RuntimeRekey,
  RuntimeStartOptions,
  RuntimeStatus,
  ScheduledTask,
  ScheduledTaskInput,
  SessionRuntimeRole,
  SettingsPatchBaseline,
  SideChatStagePromptInput,
  SideChatStateSnapshot,
  StorageCleanupId,
  StorageRevealTarget,
  TerminalCreateOptions,
  TextSearchHit,
  TextSearchResult,
  TrayConversation,
  UpdateState,
  UpgradeResult,
  VersionCheckResult,
  VersionItemStatus,
  Workspace
} from '@shared/types'
import { generateImages, normaliseImageOutputDir } from './image-generation'
import { isProjectlessPath, legacyUserDataDir, projectlessPaths } from './user-data'
import type { BrowserUseService } from './browser-use'
import { isQuitting, setTrayConversations, setTrayTheme } from './tray'
import {
  APP_RELEASE_PAGE_URL,
  checkAppVersion,
  isNewerVersion
} from './app-updates'
import {
  clearDownloadedInstaller,
  clearStaleDownloads,
  downloadAppInstaller,
  launchAppInstaller,
  pruneDownloadedInstaller,
  readDownloadedInstaller,
  supportsAppUpdate
} from './app-update-installer'
import {
  clearUpdateState,
  noteUpdateCheckStamp,
  readUpdateCheckStamps,
  readUpdateState,
  readUpdateStateForVersion,
  writeUpdateState
} from './update-state'
import { beginBundledPiCliMaintenance, checkAuth, killProcessTree, piVersion, runPiCli } from './pi/cli'
import { suggestNextPrompt } from './prompt-prediction'
import { forgetPiLaunchCache, resolvePiLaunch } from './pi/locate'
import {
  CLI_PACKAGE_NAME,
  fetchLatestCliVersionFromRegistry,
  readBundledCliStatus
} from './pi/cli-version'
import {
  activatePiCliOverlay,
  clearUnavailablePiCliOverlay,
  isPiCliOverlayVersion,
  piCliOverlayEntry,
  piCliOverlaySite,
  piCliVersionAtEntry,
  prunePiCliOverlaySites,
  readPiCliOverlay,
  removePiCliOverlaySite
} from './pi/cli-overlay'
import { spawn } from './pi/spawn'
import { modelStallRecord, recordModelStall } from './pi/model-stalls'
import {
  configureSkillCommandsCache,
  discoverSkillCommands,
  invalidateSkillCommandsCache,
  seedSkillCommandsCache
} from './pi/command-catalog'
import { effectiveTrust } from './project-trust'
import { getModelThinkingLevels } from './pi/model-catalog'
import { readTraceHint } from './pi/trace'
import type { SessionSupervisor, StandbyBootOptions } from './pi/supervisor'
import { describeRunCompletion, showDesktopNotification } from './desktop-notification'
import { shouldNotifyShellEnd, shellEndNotice } from './background-notice'
import { checkMcpStatus, readMcpConfig, removeMcpServer, setMcpServerEnabled } from './mcp'
import { hooksFilePath, readHooksFile, writeHooksFile } from './hooks'
import {
  createResource,
  installGitRepository,
  installMarketplaceEntry,
  installNpmPackage,
  listInstalledMarketplaceIds,
  listManagedPackages,
  listMarketplace,
  refreshMarketplace,
  removePackage,
  setPackageEnabled
} from './marketplace'
import { fetchPiCatalog, configurePiCatalogCache } from './pi-catalog'
import { fetchNpmCatalog, configureNpmCatalogCache } from './npm-catalog'
import { localMarketplaceEntries } from './local-packages'
import { openMarketplaceFolder } from './marketplace-folders'
import { marketplaceSetupStatus, runMarketplaceSetup } from './marketplace-setup'
import { configureNpmDetailsCache, fetchNpmPackageDetails } from './npm-details'
import type { MemoryService } from './memory/service'
import type { RemoteAccessService } from './remote-access'
import type { ImChannelService } from './channels/im-channel-service'
import { readEmojiFont } from './emoji-font'
import { nativeAppIcons } from './native-icons'
import {
  addWorktree,
  applyPatch,
  undoTurnFiles,
  commitWorkingTree,
  createBranch,
  readBranches,
  readChangeGraph,
  readCommitDetail,
  readCommitFileDiff,
  readCommitPatch,
  readCommitWorktreeDiff,
  readFileDiff,
  readLog,
  readLineCounts,
  readPatch,
  readStatus,
  removeWorktree,
  resolveGitWorktreeRoot,
  revertFile,
  stageAll,
  stageFile,
  switchBranch,
  unstageAll,
  unstageFile,
  pushBranch,
  pullBranch
} from './git'
import {
  MAX_SESSION_PR_CWDS,
  MAX_SESSION_PR_URLS,
  readPullRequest,
  readPullRequestsByUrl,
  readSessionPullRequests
} from './pull-request'
import { SettingsStore } from './settings'
import {
  createDeniedExternalChecker,
  isBlockedWindowsExternalPath,
  isDeniedExternalFile,
  isPathWithin,
  normalizeViewerPath,
  openExternalFile,
  openWorkspaceFile,
  resolveWorkspaceLocation,
  resolveWorkspacePath,
  withoutWindowsNamespacePrefix,
  type DeniedExternalChecker,
  type OpenedFile
} from './workspace-files'

export { openExternalFile, openWorkspaceFile, resolveWorkspacePath }
import {
  configureSessionIndexSnapshot,
  configureUsageIndex,
  configureSessionSearchIndex,
  forgetSessionSearchIndex,
  getAggregatedUsage,
  getSessionMeta,
  invalidateSessionCache,
  listSessions,
  normalizeSessionListAnswer,
  openSessionFile,
  pathsEqual,
  contextFileStamp,
  readSavedContext,
  readSavedContextSnapshot,
  readSessionConversation,
  readToolOutputs,
  resolveSessionRoot,
  resolveSessionRoots,
  resolveSessionFilePath,
  type SessionListDelta,
  searchSessions,
  truncateHydratedToolOutputs,
  warmRemainingSessionSearchIndexes,
  warmSessionSearchIndexes
} from './sessions'
import { isScratchSessionCwd } from './scratch-path'
import { querySystemFonts } from './fonts'
import { invalidateFileSearchWalk, searchWorkspaceFiles, walkProjectFiles } from './file-search'
import { launchEditor } from './editor-launch'
import { applyKeepAwake } from './keep-awake'
import { registerProviderIpc } from './providers/ipc'
import { cleanupStorage, readStorageUsage } from './storage-usage'
import { importSourceRoot, runImport, scanImportSources, type DataImportPaths } from './data-import'
import { TerminalManager } from './terminal'
import type { ScheduledTaskService } from './scheduled-tasks'
import type { SideChatBindingService } from './side-chats'
import type { MainConversationMirror } from './pi/main-mirror'
import type { SideChatBridgeServer } from './pi/side-chat-bridge'
import { canonicalPath, canonicalSessionFile } from './pi/session-file'
import { SESSION_TIMING_STORAGE_PREFIX, type SessionTimingReadResult } from '@shared/session-timing'
import { configureSessionTimingStore } from './session-timing'
import { readFileOriginTimingEntries, rendererRunsFromDevOrigin } from './session-timing-origin'

export interface IpcContext {
  supervisor: SessionSupervisor
  /** Installed by bridgeRuntime so the final RPC result cannot overtake output. */
  flushInlineCommand?: (id: string) => void
  settings: SettingsStore
  getWindow: () => BrowserWindow | null
  terminals: TerminalManager
  memory: MemoryService
  remote: RemoteAccessService
  remoteReady: Promise<void>
  scheduledTasks: ScheduledTaskService
  imChannels?: ImChannelService
  sideChatBindings?: SideChatBindingService
  mainMirror?: MainConversationMirror
  sideChatBridge?: SideChatBridgeServer
  /** The managed Edge/Chrome the `browser` tool drives. Optional for tests. */
  browserUse?: BrowserUseService
  /** Rebuild the tray after a setting that changes it. Optional for tests. */
  syncTray?: () => void
  /** Rebuild the native application menu after a language change. Optional for tests. */
  syncMenu?: () => void
  /** Reveal/focus the main window, reloading if it crashed while hidden or recreating on macOS. */
  revealWindow?: () => void
  /** Send to the main window or queue until `app:startup-ready` when reloading/recreating. */
  deliverToWindow?: (channel: string, payload: unknown, options?: { reveal?: boolean }) => void
}

/**
 * Instructions and memory share one appended system prompt file. Memory is
 * appended after the user's own instructions so the explicit text stays the
 * first thing the model reads.
 */
function runtimeInstructions(
  context: IpcContext,
  cwd: string,
  settingsSnapshot?: AppSettings
): string | undefined {
  const current = settingsSnapshot ?? context.settings.get()
  const user = current.customInstructions?.trim()
  const memory = context.memory.promptFor(cwd, current).trim()
  const combined = [user, memory].filter(Boolean).join('\n\n---\n\n')
  return combined || undefined
}

async function validateRuntimeSessionFile(
  file: unknown,
  cwd: string,
  sessionRoots: readonly string[] = resolveSessionRoots()
): Promise<
  | { ok: true; sessionFile?: string }
  | { ok: false; reason: 'unavailable' | 'metadata' | 'cwd' }
> {
  if (file === undefined) return { ok: true }
  const sessionFile = await resolveSessionFilePath(file, sessionRoots)
  if (!sessionFile) return { ok: false, reason: 'unavailable' }
  const meta = await getSessionMeta(sessionFile, sessionRoots)
  if (!meta?.cwd) return { ok: false, reason: 'metadata' }
  if (!(await runtimeCwdsMatch(meta.cwd, cwd))) {
    return { ok: false, reason: 'cwd' }
  }
  return { ok: true, sessionFile }
}

function runtimeSessionFileError(reason: 'unavailable' | 'metadata' | 'cwd'): string {
  if (reason === 'cwd') return 'Conversation belongs to a different working folder.'
  if (reason === 'metadata') return 'Conversation working folder could not be verified.'
  return "Conversation file is not in Pi's session store."
}

async function runtimeCwdsMatch(a: string, b: string): Promise<boolean> {
  if (pathsEqual(a, b)) return true
  try {
    return pathsEqual(await realpath(a), await realpath(b))
  } catch {
    return false
  }
}

/** Scope a renderer stop request to one registered workspace or projectless root. */
async function resolveRuntimeStopCwd(context: IpcContext, cwd: unknown): Promise<string | null> {
  if (typeof cwd !== 'string') return null
  const requested = !cwd.trim() || isProjectlessCwd(cwd) ? projectlessPath() : cwd
  if (requested && !path.isAbsolute(requested)) return null
  const roots = [projectlessPath(), ...(context.settings.get().workspaces ?? []).map(workspace => workspace.path)]
  for (const root of roots) {
    if (root && await runtimeCwdsMatch(requested, root)) return root
  }
  return null
}

export async function removeSessionFile(
  file: unknown,
  supervisor: Pick<SessionSupervisor, 'withSessionFileMutation'>,
  sessionRoots: readonly string[] = resolveSessionRoots()
): Promise<boolean> {
  const original = await openSessionFile(file, sessionRoots)
  if (!original) return false
  try {
    // The pathname is untrusted until the mutation lock is held; compare its
    // current file identity to the handle that passed the first validation.
    return await supervisor.withSessionFileMutation(original.target, async () => {
      const current = await openSessionFile(file, sessionRoots)
      if (!current) return false
      try {
        const [before, after] = await Promise.all([
          original.handle.stat({ bigint: true }),
          current.handle.stat({ bigint: true })
        ])
        if (before.dev !== after.dev || before.ino !== after.ino) return false
        // Delete the verified file itself. `shell.trashItem` used to leave a
        // copy in the OS Recycle Bin, which is not what "delete conversation"
        // means here: Archive is the reversible hide, Delete is final.
        await unlink(current.target)
        invalidateSessionCache(current.target)
        await forgetSessionSearchIndex(current.target)
        return true
      } finally {
        await current.handle.close().catch(() => {})
      }
    })
  } finally {
    await original.handle.close().catch(() => {})
  }
}

export const MAX_FILE_BYTES = 512 * 1024
const READ_FILE_FLAGS = constants.O_NONBLOCK === undefined
  ? 'r'
  : constants.O_RDONLY | constants.O_NONBLOCK

export async function readBoundedFile(
  target: string,
  maxBytes = MAX_FILE_BYTES
): Promise<{ content: string; truncated: boolean; size: number } | null> {
  let handle: FileHandle | undefined
  try {
    const beforeOpen = await stat(target)
    if (!beforeOpen.isFile()) return null
    handle = await open(target, READ_FILE_FLAGS)
    return await readBoundedHandle(handle, maxBytes)
  } catch {
    return null
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

export async function readBoundedHandle(
  handle: FileHandle,
  maxBytes: number,
  onBytesRead?: (totalRead: number) => void,
  initialStats?: Awaited<ReturnType<FileHandle['stat']>> & { size: bigint; mtimeNs: bigint; ctimeNs: bigint },
  mode: 'display' | 'search' = 'display'
): Promise<{ content: string; truncated: boolean; size: number } | null> {
  try {
    const stats = initialStats ?? await handle.stat({ bigint: true })
    if (!stats.isFile()) return null
    const byteLimit = BigInt(maxBytes)
    const truncated = stats.size > byteLimit
    const bytesToRead = Number(truncated ? byteLimit : stats.size)
    let content = ''
    if (bytesToRead > 0) {
      const buffer = Buffer.allocUnsafe(bytesToRead)
      let totalRead = 0
      while (totalRead < bytesToRead) {
        const { bytesRead } = await handle.read(buffer, totalRead, bytesToRead - totalRead, totalRead)
        if (bytesRead === 0) break
        totalRead += bytesRead
        onBytesRead?.(totalRead)
      }
      content = decodeBoundedTextBuffer(buffer.subarray(0, totalRead), mode)
    }
    const after = await handle.stat({ bigint: true })
    const changedDuringRead =
      stats.size !== after.size || stats.mtimeNs !== after.mtimeNs || stats.ctimeNs !== after.ctimeNs
    return {
      content,
      truncated: truncated || changedDuringRead,
      size: Number(after.size)
    }
  } catch {
    return null
  }
}
const MAX_SEARCH_RESULTS = 200
/** The Markdown transcript comes from the renderer; cap what it can write. */
const MAX_SESSION_MARKDOWN_BYTES = 16 * 1024 * 1024
/** Bound one directory page so a single folder cannot render an unbounded tree. */
const MAX_DIRECTORY_LIST_ENTRIES = 1_000
/** Bound directory iteration even when most names are intentionally hidden. */
const MAX_DIRECTORY_SCAN_ENTRIES = 10_000
/** Bound the file count and bytes read by a whole-project text search. */
const MAX_TEXT_SEARCH_SCAN_ENTRIES = 10_000
const MAX_TEXT_SEARCH_SCAN_BYTES = 64 * 1024 * 1024
/** How many matches of one file a text search reports. */
const MAX_TEXT_HITS_PER_FILE = 3
/** How many tool rows one batched output read may ask for. */
const MAX_TOOL_OUTPUT_BATCH = 200
/** Characters of a line shown around a text match. */
const TEXT_PREVIEW_MAX = 64
const TEXT_PREVIEW_LEAD = 12
/** The newest full-text search per window; a later query supersedes it. */
let sessionSearchSequence = 0
const latestSessionSearches = new WeakMap<object, number>()
/** The newest conversation hydration per window plus shared in-flight reads per session file. */
interface InflightHydration {
  promise: Promise<SessionHydrationResult>
  supersededChecks: Set<() => boolean>
  aborted: boolean
}
let sessionHydrationSequence = 0
const latestHydrations = new WeakMap<object, Map<'main' | 'side', number>>()
const inflightHydrations = new Map<string, InflightHydration>()
/** The newest project path search per window and UI surface; a later query supersedes it. */
let fileSearchSequence = 0
const latestFileSearches = new WeakMap<object, Map<FileSearchScope | 'default', number>>()
/** The newest project text search per window; a later query supersedes it. */
let textSearchSequence = 0
const latestTextSearches = new WeakMap<object, number>()
/** The newest image-list walk per window; a workspace change supersedes it. */
let imageListSequence = 0
const latestImageLists = new WeakMap<object, number>()
/**
 * Directories the file tree does not walk into.
 *
 * They are either huge or of no use to read, and the tree is the one
 * place where a mistake costs a lot: everything else in a project is
 * worth seeing, dot folders included.
 */
const TREE_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  '.next',
  '.nuxt',
  'target'
])

/** The kind and size of a `lstat` reading, or `null` for anything not shown. */
function linkedKindOf(info: Stats): { kind: 'file' | 'directory'; size?: number } | null {
  if (info.isDirectory()) return { kind: 'directory' }
  return info.isFile() ? { kind: 'file', size: info.size } : null
}

/**
 * What a link row points at, or `null` when the link must not be followed.
 *
 * `stat` resolves a link, and a link can name a UNC share or a device: the
 * redirector then negotiates with the remote host (or reaches the device)
 * before any guard has seen the path, so a passive listing could stall on a
 * share that never answers. Here the target is `readlink`ed — which never
 * follows — its shape judged, and then its folders are `lstat`ed one at a
 * time from the drive (or share) root down, so a link anywhere in the chain,
 * an intermediate folder or the final component (a link to a link), is
 * refused: its far end is exactly what a passive listing cannot see.
 */
async function linkedTargetKind(
  linkPath: string,
  workspace: string
): Promise<{ kind: 'file' | 'directory'; size?: number } | null> {
  let linked: string
  try {
    linked = await readlink(linkPath)
  } catch {
    return null
  }
  let target = path.isAbsolute(linked) ? linked : path.resolve(path.dirname(linkPath), linked)
  if (process.platform === 'win32') {
    // `readlink` spells a junction's target in the `\\?\` namespace; the shape
    // guard wants the path itself.
    target = withoutWindowsNamespacePrefix(target)
    // A share or a device is not followed at all. The one exception is the
    // workspace's own share: a project opened from `\\nas\…` is already being
    // read there, so a link inside it is that same read.
    if (isBlockedWindowsExternalPath(target) && !isPathWithin(workspace, target)) return null
  }
  target = path.resolve(target)
  const root = path.parse(target).root
  if (!root) return null
  const relative = path.relative(root, target)
  const parts = relative ? relative.split(path.sep) : []
  let info
  try {
    info = await lstat(root)
  } catch {
    return null
  }
  if (info.isSymbolicLink()) return null
  let current = root
  for (const part of parts) {
    current = path.join(current, part)
    try {
      info = await lstat(current)
    } catch {
      return null
    }
    if (info.isSymbolicLink()) return null
  }
  return linkedKindOf(info)
}

/** Does an unlistable target name a folder that exists but lies outside the project? */
async function isRefusedExistingFolder(root: string, dir: string): Promise<boolean> {
  if (!root) return false
  try {
    const lexical = path.resolve(root, typeof dir === 'string' ? dir : '')
    const real = await realpath(lexical)
    if (!(await stat(real)).isDirectory()) return false
    const realRoot = await realpath(root).catch(() => root)
    return !isPathWithin(realRoot, real)
  } catch {
    return false
  }
}

function appDataPath(): string | undefined {
  try {
    return app.getPath('appData')
  } catch {
    return undefined
  }
}

function projectlessPath(): string {
  return path.join(app.getPath('userData'), 'chats')
}

function allProjectlessPaths(): string[] {
  return projectlessPaths(app.getPath('userData'), appDataPath())
}

function isProjectlessCwd(candidate: string): boolean {
  return isProjectlessPath(candidate, app.getPath('userData'), appDataPath())
}

function projectlessRoot(): string {
  const dir = projectlessPath()
  // This folder is also handed to child processes as their cwd (Pi CLI
  // installs, one-shot titles). Windows spawn fails with ENOENT when the cwd
  // does not exist, so it has to be there before anything runs inside it.
  mkdirSync(dir, { recursive: true })
  return dir
}

/** Keep the default working directory out of the user's project list. */
function withoutProjectFolder<T extends { cwd: string }>(session: T): T {
  return session.cwd && isProjectlessCwd(session.cwd)
    ? { ...session, cwd: '' }
    : session
}

/**
 * The folders the reader chose, which the scratch rule must not hide.
 *
 * The library leaves sessions recorded under the OS temp folder out (see
 * `isScratchSessionCwd`), but a folder the reader registered is a project even
 * if it lives there — and the projectless chats folder is a project in the
 * same sense when `PI_DESKTOP_USER_DATA` points inside temp. Their rows are
 * the library's, so the keep list travels with the same two doors.
 */
function scratchKeepRoots(settings: AppSettings): string[] {
  const keep = [...allProjectlessPaths()]
  for (const workspace of settings.workspaces) {
    if (workspace.path) keep.push(workspace.path)
    for (const folder of workspace.folders ?? []) keep.push(folder)
  }
  return keep
}

/**
 * The workspace the user is looking at.
 * A background conversation keeps its own cwd inside its process; git and
 * files follow the view, not whichever agent happens to be running.
 */
function workspaceRoot(context: IpcContext): string {
  const settings = context.settings.get()
  if (settings.activeWorkspaceId === null) return projectlessRoot()
  const active = settings.workspaces.find((w) => w.id === settings.activeWorkspaceId)
  return active?.path ?? settings.workspaces[0]?.path ?? ''
}

function gitWorkspaceRoot(context: IpcContext, expectedRoot?: unknown): string {
  const root = workspaceRoot(context)
  if (expectedRoot !== undefined && (
    typeof expectedRoot !== 'string' || !path.isAbsolute(expectedRoot) ||
    !root || workspacePathKey(root) !== workspacePathKey(expectedRoot)
  )) {
    throw new Error('The active project changed before Git could start.')
  }
  return root
}

async function gitWorktreeRoot(context: IpcContext, expectedRoot?: unknown): Promise<string> {
  const workspace = gitWorkspaceRoot(context, expectedRoot)
  const root = await resolveGitWorktreeRoot(workspace)
  if (!root) throw new Error('The active project is not inside a Git worktree.')
  gitWorkspaceRoot(context, workspace)
  return root
}

async function gitWrite<T extends GitCommitResult>(
  context: IpcContext,
  action: (root: string) => Promise<T>,
  expectedRoot: unknown
): Promise<T | GitCommitResult> {
  try {
    const workspace = expectedRoot ?? ''
    const root = await gitWorktreeRoot(context, workspace)
    const result = await context.supervisor.withCwdLock(root, () => {
      gitWorkspaceRoot(context, workspace)
      return action(root)
    })
    if (result.ok) invalidateFileSearchWalk()
    return result
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Every root folder registered across workspaces, including multi-folder entries. */
function registeredWorkspaceFolders(context: IpcContext): string[] {
  const seen = new Set<string>()
  const folders: string[] = []
  for (const workspace of context.settings.get().workspaces ?? []) {
    for (const candidate of [workspace.path, ...(workspace.folders ?? [])]) {
      const trimmed = typeof candidate === 'string' ? candidate.trim() : ''
      if (!trimmed) continue
      const key = workspacePathKey(trimmed)
      if (seen.has(key)) continue
      seen.add(key)
      folders.push(trimmed)
    }
  }
  return folders
}

/**
 * The folder a sidebar row's read may use, or undefined when it is not one.
 *
 * A conversation row names its own folder, which can be a project other than
 * the one on screen, so this gate is about the app's registered folders rather
 * than about the active project. A path that is not absolute, or that no
 * workspace names, is refused before any process starts in it.
 */
function sessionFolderRoot(context: IpcContext, rawRoot: unknown): string | undefined {
  if (typeof rawRoot !== 'string') return undefined
  const trimmed = rawRoot.trim()
  if (!trimmed || !path.isAbsolute(trimmed)) return undefined
  const key = workspacePathKey(trimmed)
  return registeredWorkspaceFolders(context).find((folder) => workspacePathKey(folder) === key)
}

function appSecretFiles(): string[] {
  try {
    const userData = app.getPath('userData')
    const legacy = legacyUserDataDir(userData, appDataPath())
    const dirs = legacy ? [userData, legacy] : [userData]
    return dirs.flatMap((dir) => [
      path.join(dir, 'im-channels.json'),
      path.join(dir, 'remote-access.json')
    ])
  } catch {
    return []
  }
}

type RuntimeCwdRegistration =
  | { kind: 'projectless'; path: string }
  | { kind: 'workspace'; id: string; path: string }

interface ResolvedRuntimeCwd {
  cwd: string
  registration: RuntimeCwdRegistration
}

function runtimeCwdStillRegistered(
  context: IpcContext,
  resolved: ResolvedRuntimeCwd,
  settingsSnapshot?: AppSettings
): boolean {
  const registration = resolved.registration
  if (registration.kind === 'projectless') {
    return workspacePathKey(projectlessPath()) === workspacePathKey(registration.path)
  }
  const targetKey = workspacePathKey(registration.path)
  return (settingsSnapshot ?? context.settings.get()).workspaces.some(workspace =>
    workspace.id === registration.id &&
    [workspace.path, ...(workspace.folders ?? [])].some(
      (folder) => typeof folder === 'string' && folder.trim() && workspacePathKey(folder) === targetKey
    )
  )
}

async function resolveRuntimeCwd(
  context: IpcContext,
  cwd: unknown,
  settingsSnapshot?: AppSettings
): Promise<ResolvedRuntimeCwd | null> {
  if (cwd !== undefined && cwd !== null && typeof cwd !== 'string') return null
  const requested = typeof cwd === 'string' ? cwd : ''
  if (requested && !path.isAbsolute(requested)) return null
  const target = !requested || isProjectlessCwd(requested) ? projectlessRoot() : requested
  const projectless = projectlessPath()
  const roots: { path: string; registration: RuntimeCwdRegistration }[] = [
    { path: projectless, registration: { kind: 'projectless', path: projectless } }
  ]
  for (const workspace of (settingsSnapshot ?? context.settings.get()).workspaces ?? []) {
    const seenWorkspaceFolders = new Set<string>()
    for (const candidate of [workspace.path, ...(workspace.folders ?? [])]) {
      const trimmed = typeof candidate === 'string' ? candidate.trim() : ''
      if (!trimmed) continue
      const key = workspacePathKey(trimmed)
      if (seenWorkspaceFolders.has(key)) continue
      seenWorkspaceFolders.add(key)
      roots.push({
        path: trimmed,
        registration: { kind: 'workspace', id: workspace.id, path: trimmed }
      })
    }
  }

  const targetKey = workspacePathKey(target)
  const orderedRoots = [
    ...roots.filter((root) => root.path && workspacePathKey(root.path) === targetKey),
    ...roots.filter((root) => root.path && workspacePathKey(root.path) !== targetKey)
  ]
  for (const root of orderedRoots) {
    const location = await resolveWorkspaceLocation(root.path, target)
    if (!location || location.root !== location.target) continue
    try {
      if ((await stat(location.target)).isDirectory()) {
        return { cwd: location.target, registration: root.registration }
      }
    } catch {
      // A workspace can disappear after it was listed in settings.
    }
  }
  return null
}

/** Fingerprint of every setting baked into a Pi process at spawn time. */
export function standbyConfigFingerprint(settings: Partial<AppSettings>, cwd: string): string {
  return JSON.stringify([
    settings.piPath ?? '',
    effectiveTrust(settings as AppSettings, cwd),
    settings.externalChatFolder ?? '',
    settings.computerUse === true,
    settings.browserUse === true,
    settings.skillContext === 'all' ? 'all' : 'on-demand',
    settings.imageOutputDir ?? '',
    settings.subagentModel ?? '',
    settings.subagentProvider ?? '',
    settings.subagentThinking ?? '',
    settings.defaultPlanMode === true
  ])
}

function matchPreverifiedStandbyCwd(
  context: IpcContext,
  cwd: unknown,
  settingsSnapshot?: AppSettings
): ResolvedRuntimeCwd | null {
  if (cwd !== undefined && cwd !== null && typeof cwd !== 'string') return null
  const hint = context.supervisor.standbyCwdHint?.()
  if (!hint?.cwd || !hint.cwdRegistration) return null
  const requested = typeof cwd === 'string' ? cwd : ''
  if (requested === '') {
    if (hint.requestedCwd !== '') return null
  } else {
    if (!path.isAbsolute(requested) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(requested)) return null
    const matches =
      requested === hint.cwd ||
      requested === hint.requestedCwd ||
      workspacePathKey(requested) === workspacePathKey(hint.cwd) ||
      (Boolean(hint.requestedCwd) && workspacePathKey(requested) === workspacePathKey(hint.requestedCwd!))
    if (!matches) return null
  }
  const resolved: ResolvedRuntimeCwd = {
    cwd: hint.cwd,
    registration: hint.cwdRegistration as RuntimeCwdRegistration
  }
  return runtimeCwdStillRegistered(context, resolved, settingsSnapshot) ? resolved : null
}

/**
 * Read the in-process settings snapshot when available (`SettingsStore.getCached`),
 * falling back to `get()` for minimal test doubles that only implement `get()`.
 */
function readCachedSettings(store: Pick<SettingsStore, 'get'> & Partial<Pick<SettingsStore, 'getCached'>>): AppSettings {
  return typeof store.getCached === 'function' ? store.getCached() : store.get()
}

const STANDBY_AFFECTING_SETTINGS = [
  'piPath',
  'trustProject',
  'projectTrust',
  'externalChatFolder',
  'computerUse',
  'browserUse',
  'skillContext',
  'imageOutputDir',
  'subagentModel',
  'subagentProvider',
  'subagentThinking',
  'defaultPlanMode',
  'model',
  'thinkingLevel',
  'customInstructions',
  'activeWorkspaceId',
  'workspaces'
] as const

async function buildStandbyBootOptions(
  context: Pick<IpcContext, 'settings' | 'supervisor' | 'memory'>
): Promise<StandbyBootOptions | null> {
  if (process.env.PI_DESKTOP_STANDBY === '0') return null
  if (process.env.PI_DESKTOP_SESSION || process.env.PI_DESKTOP_SETTINGS || process.env.PI_DESKTOP_EXPORT) {
    return null
  }
  const current = context.settings.get()
  const active = current.workspaces.find((workspace) => workspace.id === current.activeWorkspaceId)
  const target = current.activeWorkspaceId === null ? undefined : (active ?? current.workspaces[0])
  const requestedCwd = target?.path ?? ''
  const resolvedCwd = await resolveRuntimeCwd(context as IpcContext, requestedCwd)
  if (!resolvedCwd || !runtimeCwdStillRegistered(context as IpcContext, resolvedCwd)) return null
  const cwd = resolvedCwd.cwd
  const latest = context.settings.get()
  return {
    cwd,
    requestedCwd,
    cwdRegistration: resolvedCwd.registration,
    model: latest.model,
    thinkingLevel: latest.thinkingLevel,
    defaultAgentMode: latest.defaultPlanMode === true ? 'plan' : 'default',
    customInstructions: runtimeInstructions(context as IpcContext, cwd),
    trustProject: effectiveTrust(latest, cwd),
    piPath: latest.piPath?.trim() ?? '',
    configFingerprint: standbyConfigFingerprint(latest, cwd)
  }
}

/**
 * Start a standby Pi process for the startup conversation while the Electron
 * window and renderer bundle are loading.
 *
 * Uses the same workspace selection rule as `bootstrap()` in the renderer so
 * the first conversation's `runtime:ensure` claims an already-ready runtime in
 * memory instead of paying Pi's cold start after the composer appears.
 */
export async function prebootStartupConversation(
  context: Pick<IpcContext, 'settings' | 'supervisor' | 'memory'>
): Promise<boolean> {
  const options = await buildStandbyBootOptions(context)
  if (!options) return false
  return context.supervisor.prebootStandby(options)
}

/** An explicit directory belongs to the original hand-off, even after a view change. */
export function resolveTerminalCwd(context: IpcContext, requested: unknown): string {
  if (requested === undefined) return workspaceRoot(context) || projectlessRoot()
  if (requested === '' || (typeof requested === 'string' && isProjectlessCwd(requested))) return projectlessRoot()
  const wanted = typeof requested === 'string' ? requested.trim() : ''
  if (!path.isAbsolute(wanted)) throw new Error('Working folder is not an available workspace.')
  const candidate = path.resolve(wanted)
  const realCandidate = canonicalPath(candidate)
  const roots = [
    projectlessPath(),
    ...registeredWorkspaceFolders(context)
  ]
  for (const root of roots) {
    if (root && isPathWithin(root, candidate) && isPathWithin(canonicalPath(root), realCandidate)) return candidate
  }
  throw new Error('Working folder is not an available workspace.')
}

/** The picture types the inspector's viewer can draw, by file extension. */
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif'
}
const MAX_IMAGE_BASE64_CHARS = Math.ceil(MAX_IMAGE_DATA_BYTES / 3) * 4

/** Decode only a bounded image payload; the string may be a data URL or raw base64. */
function decodeImageData(data: unknown): Buffer | null {
  if (typeof data !== 'string' || data.length > MAX_IMAGE_BASE64_CHARS + 256) return null
  const comma = data.indexOf(',')
  const base64 = comma === -1 ? data : data.slice(comma + 1)
  if (!base64 || base64.length > MAX_IMAGE_BASE64_CHARS) return null
  const bytes = Buffer.from(base64, 'base64')
  return bytes.length > 0 && bytes.length <= MAX_IMAGE_DATA_BYTES ? bytes : null
}

/** Read a bounded image through one file handle so growth after stat cannot exceed the limit. */
async function readImageBytes(target: string, maxBytes: number): Promise<Buffer | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(target, READ_FILE_FLAGS)
    return await readImageBytesFromHandle(handle, maxBytes)
  } catch {
    return null
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

async function readImageBytesFromHandle(handle: FileHandle, maxBytes: number): Promise<Buffer | null> {
  try {
    const stats = await handle.stat()
    if (!stats.isFile() || stats.size > maxBytes) return null
    const buffer = Buffer.alloc(stats.size)
    let totalRead = 0
    while (totalRead < buffer.length) {
      const { bytesRead } = await handle.read(buffer, totalRead, buffer.length - totalRead, totalRead)
      if (bytesRead === 0) return null
      totalRead += bytesRead
    }
    return buffer
  } catch {
    return null
  }
}

/**
 * The picture types a pasted file may be written as, by file extension.
 *
 * Anything else is refused: a file the viewer cannot draw and Pi cannot read
 * back as a picture would only get in the way of the message.
 */
const PASTED_IMAGE_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp'
}

/** The extension for a clipboard mime type, or `null` when it is not one. */
function pastedImageExtension(mimeType: string): string | null {
  const key = (mimeType || '').split(';')[0].trim().toLowerCase()
  return PASTED_IMAGE_EXT[key] ?? null
}

/**
 * A picture of the open project as a data URL.
 *
 * The renderer may not read the disk, so the bytes come across as a data URL
 * the viewer can paint. Anything that is not an image inside a registered
 * project, or that is too large to hand to a `<img>`, is `null` rather than an
 * error.
 *
 * The read spans the registered projects, not just the active one: a nested
 * project is a workspace of its own, so a transcript opened from it still shows
 * the pictures its parent project produced. That is the whole widening — a path
 * outside every registered root is refused, and each root is still checked with
 * `openWorkspaceFile` (realpath, hard links, the named file).
 */
export async function readImageDataUrl(
  context: IpcContext,
  file: string,
  maxBytes = MAX_IMAGE_DATA_BYTES
): Promise<string | null> {
  const root = workspaceRoot(context)
  let opened = await openWorkspaceFile(root, file)
  if (!opened && typeof file === 'string' && path.isAbsolute(file)) {
    for (const folder of registeredWorkspaceFolders(context)) {
      if (folder === root) continue
      opened = await openWorkspaceFile(folder, file)
      if (opened) break
    }
  }
  if (!opened) return null
  try {
    const type = IMAGE_MIME[path.extname(opened.target).toLowerCase()]
    if (!type) return null
    const requestedLimit = Number.isFinite(maxBytes)
      ? Math.max(0, Math.floor(maxBytes))
      : MAX_IMAGE_DATA_BYTES
    const byteLimit = Math.min(requestedLimit, MAX_IMAGE_DATA_BYTES)
    const bytes = await readImageBytesFromHandle(opened.handle, byteLimit)
    return bytes ? `data:${type};base64,${bytes.toString('base64')}` : null
  } finally {
    await opened.handle.close().catch(() => {})
  }
}

/**
 * Why a viewer read found nothing, read from the candidate path it tried.
 *
 * The gates answer `null`, not a reason, so the reason is read from the path
 * afterwards — one `stat`, only on the failure path. A regular file that the
 * gates refused exists and is not missing: the door is what refused it.
 */
async function viewerReadFailure(candidate: string): Promise<FileReadFailure> {
  try {
    const info = await stat(candidate)
    return info.isDirectory() ? 'folder' : 'blocked'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable'
  }
}

/**
 * The file the Files page shows, read from the handle it was opened with.
 *
 * The workspace is the normal answer. A path that belongs to another
 * registered project is read through the same verified gate, as pictures are
 * (`readImageDataUrl`), so a conversation opened from a nested project still
 * shows the files it names. A path outside every registered project is still a
 * file the reader asked to see — Pi writes extensions under the user's home and
 * helper files under a temp folder — so it is read bounded from its own
 * handle. The gate's refusals *inside* a project (a hard link, a link that
 * escapes it) are never retried through that door: containment is what those
 * paths were judged under.
 *
 * The path is first normalized the way Pi itself resolved it
 * (`normalizeViewerPath`): a Git Bash spelling names its drive path, and a
 * rooted path with no drive belongs to the project's drive — not to whichever
 * folder the app was launched from.
 */
export async function readFileForViewerResult(
  context: IpcContext,
  file: string
): Promise<FileReadResult> {
  const opened = await openViewerFile(context, file)
  if ('reason' in opened) return { ok: false, reason: opened.reason }
  try {
    const result = await readBoundedHandle(opened.file.handle, MAX_FILE_BYTES, undefined, opened.file.stats)
    if (!result) return { ok: false, reason: 'unreadable' }
    return {
      ok: true,
      file: {
        path: opened.file.target,
        content: result.content,
        truncated: result.truncated,
        size: result.size,
        language: languageForFilePath(opened.file.target) || 'text'
      }
    }
  } finally {
    await opened.file.handle.close().catch(() => {})
  }
}

/**
 * The size on disk of the file a viewer names, through the same doors as its
 * read: the workspace gate, another registered project, or the external door
 * for a file outside every project. `null` when the gate refuses it, the file
 * is gone, or it is not a regular file.
 *
 * The artifact card asks for this without reading the bytes — a 400 MB PDF is
 * a size, not a preview — and the answer carries no content back.
 */
export async function fileSizeForViewer(
  context: IpcContext,
  file: string
): Promise<number | null> {
  const opened = await openViewerFile(context, file)
  if ('reason' in opened) return null
  try {
    const { stats } = opened.file
    if (!stats.isFile()) return null
    const size = Number(stats.size)
    return Number.isSafeInteger(size) ? size : null
  } finally {
    await opened.file.handle.close().catch(() => {})
  }
}

/** The file a viewer names, opened through the same gates both answers use. */
async function openViewerFile(
  context: IpcContext,
  file: string
): Promise<{ file: OpenedFile } | { reason: FileReadFailure }> {
  const root = workspaceRoot(context)
  const named = normalizeViewerPath(file, root)
  if (!named) return { reason: 'blocked' }
  let opened = await openWorkspaceFile(root, named)
  // What the workspace door resolved, kept for the failure reading.
  let candidate = path.resolve(root || process.cwd(), named)
  if (!opened && path.isAbsolute(named)) {
    const absolute = path.resolve(named)
    candidate = absolute
    // A Windows device, an alternate data stream or a UNC share is not a file
    // the viewer can read, and the containment probe below would `realpath`
    // it first — which can stat a share that never answers.
    if (process.platform === 'win32' && isBlockedWindowsExternalPath(absolute)) {
      return { reason: 'blocked' }
    }
    const projectRoots = registeredWorkspaceFolders(context)
    let belongsToProject = projectRoots.some((folder) => isPathWithin(folder, absolute))
    if (!belongsToProject && projectRoots.length > 0) {
      try {
        const realAbsolute = await realpath(absolute)
        for (const folder of projectRoots) {
          try {
            if (isPathWithin(await realpath(folder), realAbsolute)) {
              belongsToProject = true
              break
            }
          } catch {
            /* ignore missing project folders */
          }
        }
      } catch {
        /* missing or broken targets will be rejected below */
      }
    }
    if (belongsToProject) {
      // A registered project (or symlinked root) the active read did not cover: same rules.
      for (const folder of projectRoots) {
        if (folder === root) continue
        opened = await openWorkspaceFile(folder, absolute)
        if (opened) break
      }
    } else {
      opened = await openExternalFile(absolute, appSecretFiles())
    }
  }
  if (!opened) return { reason: await viewerReadFailure(candidate) }
  // The workspace gate proves containment, not what a file is: a project
  // that is itself an agent or app-data folder would otherwise hand
  // `auth.json` (or the app's own `.tmp` copy of a store) to the viewer. The
  // opened handle's identity and its resolved path decide, whichever door
  // opened it.
  if (await isDeniedExternalFile(opened.target, opened.stats, appSecretFiles())) {
    await opened.handle.close().catch(() => {})
    return { reason: 'blocked' }
  }
  return { file: opened }
}

/** The viewer's read as a file-or-nothing answer, for callers that do not need the reason. */
export async function readFileForViewer(
  context: IpcContext,
  file: string
): Promise<FileContent | null> {
  const result = await readFileForViewerResult(context, file)
  return result.ok ? result.file : null
}

function workspaceName(dir: string): string {
  const base = path.basename(dir)
  return base || dir
}

function createWorkspace(dir: string): Workspace {
  return { id: randomUUID(), path: dir, name: workspaceName(dir), lastOpenedAt: Date.now() }
}

function workspacePathKey(value: string): string {
  const resolved = path.resolve(value).replace(/[/\\]+$/, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Enough pictures for the viewer's paging, without walking a huge media tree. */
const MAX_IMAGE_RESULTS = 1000
/** Bound image listing even when the project contains few or no pictures. */
const MAX_IMAGE_SCAN_ENTRIES = 100_000
/** The picture types the viewer can list, taken from the types it can draw. */
const IMAGE_EXTENSIONS = new Set(Object.keys(IMAGE_MIME).map((extension) => extension.slice(1)))

const SEARCH_STAT_CONCURRENCY = 16
const TEXT_SEARCH_CONCURRENCY = 12

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workers = Math.min(limit, items.length)
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex++
        results[index] = await worker(items[index]!, index)
      }
    })
  )
  return results
}

/**
 * Every picture of one project.
 *
 * The image page used to ask `fs:search` once per extension, which walked the
 * whole project nine times for the same answer; it now reads the shared walk
 * (`file-search.ts`), and takes the list the `@` menu already walked when one is
 * young — opening the page then pays for the pictures' sizes, not for finding them.
 * The skip list and the depth cap are the ones the file search uses, so both see
 * the same project.
 */
export async function listProjectImages(
  root: string,
  limit = MAX_IMAGE_RESULTS,
  shouldStop: () => boolean = () => false
): Promise<ImageListResult> {
  if (!root) return { entries: [], truncated: false }
  const candidates: Array<{ name: string; full: string }> = []
  const walked = await walkProjectFiles(
    root,
    (file) => {
      const extension = path.extname(file.name).slice(1).toLowerCase()
      if (!IMAGE_EXTENSIONS.has(extension)) return true
      candidates.push({ name: file.name, full: file.full })
      // The viewer pages through `limit` pictures; more is not worth the walk.
      return candidates.length < limit
    },
    {
      maxEntries: MAX_IMAGE_SCAN_ENTRIES,
      superseded: shouldStop,
      preferKept: true,
      keep: true
    }
  )
  if (shouldStop()) return { entries: [], truncated: walked.truncated }
  const truncated = walked.truncated || candidates.length >= limit
  const results = await mapWithConcurrency(candidates, SEARCH_STAT_CONCURRENCY, async ({ name, full }): Promise<FileEntry> => {
    let size: number | undefined
    try {
      const info = await lstat(full)
      if (info.isFile()) size = info.size
    } catch {
      size = undefined
    }
    return { name, path: full, kind: 'file', size }
  })
  if (shouldStop()) {
    return { entries: [], truncated }
  }
  results.sort((a, b) => a.path.localeCompare(b.path))
  return { entries: results, truncated }
}

/**
 * Map a lower-cased query match back to its UTF-16 start and length in `raw`.
 *
 * Common lines keep the cheap `indexOf` with zero extra allocations. When a
 * Unicode case fold changes string length (e.g. `İ` -> `i\u0307`), walk code
 * points once so highlights and offsets never shift or drop the hit.
 */
export function findTextMatchInLine(
  raw: string,
  needle: string
): { start: number; length: number } | null {
  if (!needle) return null
  const folded = raw.toLowerCase()
  const at = folded.indexOf(needle)
  if (at === -1) return null
  return originalMatch(raw, folded.length, at, needle.length)
}

function originalMatch(raw: string, foldedLength: number, at: number, length: number) {
  if (foldedLength === raw.length) return { start: at, length }
  const foldedEnd = at + length
  let foldedPos = 0
  let start = -1
  let end = -1
  for (let i = 0; i < raw.length; ) {
    const codePoint = raw.codePointAt(i)!
    const step = codePoint > 0xffff ? 2 : 1
    const width = codePoint < 128 ? 1 : raw.slice(i, i + step).toLowerCase().length
    const pieceStart = foldedPos
    const pieceEnd = foldedPos + width
    if (start === -1 && pieceEnd > at) start = i
    if (pieceStart < foldedEnd && pieceEnd >= foldedEnd) {
      end = i + step
      break
    }
    foldedPos = pieceEnd
    i += step
  }
  if (start === -1 || end === -1 || end <= start) return null
  return { start, length: end - start }
}

/**
 * Find up to three matches of `needle` in one text file.
 *
 * A session or a lock file can match almost every line, and past a handful of
 * rows per file the list stops being readable — the search moves on instead.
 * A NUL byte means the file is binary, and a preview of its bytes is not
 * something the reader could use, so it is not a result.
 */
async function searchFileText(
  root: string,
  file: string,
  needle: string,
  remainingHits: number,
  remainingBytes: number,
  preResolvedRoot: string | undefined,
  superseded: () => boolean,
  deniedChecker?: DeniedExternalChecker
): Promise<{ hits: TextSearchHit[]; bytesRead: number; budgetExceeded: boolean; incomplete: boolean }> {
  const perFile = Math.min(remainingHits, MAX_TEXT_HITS_PER_FILE)
  if (perFile <= 0 || remainingBytes <= 0) {
    return { hits: [], bytesRead: 0, budgetExceeded: remainingBytes <= 0, incomplete: false }
  }

  const opened = await openWorkspaceFile(root, file, preResolvedRoot)
  if (!opened) return { hits: [], bytesRead: 0, budgetExceeded: false, incomplete: true }
  let content: string
  let bytesRead = 0
  try {
    // The search is a second reader of the same workspace files, so it obeys
    // the viewer's rule: a project that is itself an agent or app-data folder
    // must not expose the credential stores (or the app's own copies of them)
    // in its result previews. The caller reports the skip as incomplete.
    const denied = deniedChecker
      ? deniedChecker.isDenied(opened.target, opened.stats)
      : await isDeniedExternalFile(opened.target, opened.stats, appSecretFiles())
    if (denied) {
      return { hits: [], bytesRead: 0, budgetExceeded: false, incomplete: true }
    }
    const stats = opened.stats
    if (!stats.isFile() || stats.size === 0n) {
      return { hits: [], bytesRead: 0, budgetExceeded: false, incomplete: false }
    }
    if (stats.size > BigInt(MAX_FILE_BYTES)) {
      return { hits: [], bytesRead: 0, budgetExceeded: false, incomplete: true }
    }
    if (stats.size > BigInt(remainingBytes)) {
      return { hits: [], bytesRead: 0, budgetExceeded: true, incomplete: false }
    }
    if (superseded()) return { hits: [], bytesRead, budgetExceeded: false, incomplete: false }
    const result = await readBoundedHandle(
      opened.handle,
      Math.min(MAX_FILE_BYTES, remainingBytes),
      (totalRead) => {
        bytesRead = totalRead
      },
      stats,
      'search'
    )
    // A file past the read cap is skipped rather than half-read: a hit in the
    // part that was never read would be a result the user cannot find.
    if (result?.size && result.size > remainingBytes) {
      return { hits: [], bytesRead, budgetExceeded: true, incomplete: false }
    }
    if (!result) {
      return { hits: [], bytesRead, budgetExceeded: false, incomplete: true }
    }
    if (result.size === 0) {
      return { hits: [], bytesRead, budgetExceeded: false, incomplete: false }
    }
    if (result.truncated) {
      // The file may have changed during the read. Charge the actual bytes
      // consumed before scanning on or reporting the incomplete result.
      return { hits: [], bytesRead, budgetExceeded: false, incomplete: true }
    }
    content = result.content
  } catch {
    return { hits: [], bytesRead: 0, budgetExceeded: false, incomplete: true }
  } finally {
    await opened.handle.close().catch(() => {})
  }
  if (superseded() || !content) {
    return { hits: [], bytesRead, budgetExceeded: false, incomplete: false }
  }
  const folded = content.toLowerCase()
  let nextMatch = folded.indexOf(needle)
  if (nextMatch < 0) {
    return { hits: [], bytesRead, budgetExceeded: false, incomplete: false }
  }

  // Case folding can expand a character but never adds a line break. Walk
  // both sets of line boundaries only when their offsets can differ.
  const stableOffsets = folded.length === content.length
  const hits: TextSearchHit[] = []
  let lineStart = 0
  let foldedStart = 0
  let lineNumber = 1
  while (lineStart <= content.length) {
    if (hits.length >= perFile) break
    let newline = content.indexOf('\n', lineStart)
    let foldedNewline = stableOffsets ? newline : folded.indexOf('\n', foldedStart)
    while (newline !== -1 && foldedNewline < nextMatch) {
      lineStart = newline + 1
      foldedStart = foldedNewline + 1
      lineNumber += 1
      newline = content.indexOf('\n', lineStart)
      foldedNewline = stableOffsets ? newline : folded.indexOf('\n', foldedStart)
    }
    const lineEnd = newline === -1 ? content.length : newline
    // Windows line endings keep the \r; leaving it in would end the preview
    // with a stray character.
    const line = content.slice(lineStart, lineEnd)
    const raw = line.endsWith('\r') ? line.slice(0, -1) : line
    const foldedEnd = (foldedNewline === -1 ? folded.length : foldedNewline) - (line.length - raw.length)
    const match = nextMatch + needle.length <= foldedEnd
      ? originalMatch(raw, foldedEnd - foldedStart, nextMatch - foldedStart, needle.length)
      : null
    if (match) {
      // The preview drops the indentation of the line, so the match offset moves
      // with it. The offsets that go back to the renderer point into the preview.
      const trimmed = raw.trim()
      if (trimmed) {
        const offset = match.start - (raw.length - raw.trimStart().length)
        if (offset >= 0 && offset + match.length <= trimmed.length) {
          const from = offset > TEXT_PREVIEW_LEAD ? offset - TEXT_PREVIEW_LEAD : 0
          let to = Math.min(trimmed.length, from + TEXT_PREVIEW_MAX)
          // A match longer than the window keeps its length; the row then shortens
          // the rest with an ellipsis of its own.
          if (offset + match.length > to) to = Math.min(trimmed.length, offset + match.length)
          const prefix = from > 0 ? '…' : ''
          const suffix = to < trimmed.length ? '…' : ''
          const body = trimmed.slice(from, to)

          hits.push({
            path: file,
            line: lineNumber,
            column: match.start + 1,
            preview: `${prefix}${body}${suffix}`,
            matchStart: prefix.length + (offset - from),
            matchLength: match.length
          })
        }
      }
    }
    if (newline === -1 || hits.length >= perFile) break
    lineStart = newline + 1
    lineNumber += 1
    foldedStart = foldedNewline + 1
    nextMatch = folded.indexOf(needle, foldedStart)
    if (nextMatch < 0) break
  }
  return { hits, bytesRead, budgetExceeded: false, incomplete: false }
}

const PI_CLI_PACKAGE_NAME = CLI_PACKAGE_NAME

/**
 * The npm fallback: npm alone honours the reader's own registry and proxy
 * settings. It asks for the package, not a range — upstream's `latest` is the
 * version to offer, exactly as the registry lookup does.
 *
 * npm is slow to start and slower on a cold cache (194 s was measured against
 * 2.5 s warm), so it gets a budget that can actually finish instead of the 8 s
 * that used to cut it off — and a cut-off check reads as "up to date", which is
 * how the CLI update went missing.
 */
function fetchLatestPiCliVersionFromNpm(): Promise<string> {
  return runNpmCommand(
    ['view', PI_CLI_PACKAGE_NAME, 'version', '--json'],
    process.cwd(),
    90_000
  ).then(({ stdout }) => {
    let reported: unknown
    try {
      reported = JSON.parse(stdout.trim())
    } catch {
      throw new Error('npm returned an invalid Pi CLI version')
    }
    // A plain `npm view <package> version` answers one version; a range would
    // answer the array of matching ones, and the last is not necessarily latest.
    const versions = (Array.isArray(reported) ? reported : [reported])
      .filter((value): value is string => typeof value === 'string')
    const version = versions.at(-1)
    if (!version) throw new Error('No version returned by npm')
    return version
  })
}

/**
 * What upstream publishes as current, whatever this checkout happens to pin.
 *
 * The CLI is a component the app drives, not part of its own release, so the
 * answer must follow the registry's `latest` rather than a `package.json` range
 * or a lockfile. A checkout whose range lags behind upstream used to be told it
 * was up to date — the update could never be offered.
 */
async function fetchLatestPiCliVersion(): Promise<string> {
  return (
    (await fetchLatestCliVersionFromRegistry(PI_CLI_PACKAGE_NAME)) ??
    (await fetchLatestPiCliVersionFromNpm())
  )
}

/**
 * The bundled CLI's reading on its own.
 *
 * Every build asks the registry: an installed app carries one CLI in
 * `app.asar.unpacked`, but the app may have installed a newer copy for itself
 * in its data folder (see `pi/cli-overlay.ts`), and that copy is still the
 * agent this app drives. Only a CLI the reader pointed the app at is out of
 * scope — replacing that one would overwrite something the app does not own.
 *
 * This is deliberately separate from `app:checkUpdate`: the app release is
 * fetched from GitHub and is the reader's choice (`automaticUpdates`), while
 * the CLI this app drives is checked on its own — a stale agent is a wrong
 * answer, not a missing feature.
 */
async function checkPiCliVersion(piPath: string | undefined): Promise<VersionItemStatus> {
  const current = (await piVersion(piPath)) || '1.4.0'
  return readBundledCliStatus(current, resolvePiLaunch(piPath).source, fetchLatestPiCliVersion)
}

interface NpmCommandOutput {
  stdout: string
  stderr: string
}

const NPM_ERROR_TAIL_CHARS = 4_000

function appendTail(current: string, chunk: Buffer | string): string {
  const next = current + String(chunk)
  return next.length > NPM_ERROR_TAIL_CHARS ? next.slice(-NPM_ERROR_TAIL_CHARS) : next
}

/** Run npm without a shell and kill its full process tree on timeout. */
function runNpmCommand(
  args: string[],
  cwd: string,
  timeoutMs: number,
  onOutput?: (chunk: string) => void
): Promise<NpmCommandOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn('npm', args, {
      cwd,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    // eslint-disable-next-line prefer-const -- its single assignment is below; `finish` above reads it first.
    let timeout: NodeJS.Timeout | undefined

    const finish = (error?: Error, result?: NpmCommandOutput): void => {
      if (settled) return
      settled = true
      if (timeout) clearTimeout(timeout)
      if (error) reject(error)
      else resolve(result ?? { stdout, stderr })
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = appendTail(stdout, chunk)
      onOutput?.(String(chunk))
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = appendTail(stderr, chunk)
      onOutput?.(String(chunk))
    })
    child.once('error', (error) => {
      if (!timedOut) finish(error)
    })
    child.once('close', (code, signal) => {
      if (timedOut) return
      if (code === 0) {
        finish(undefined, { stdout, stderr })
        return
      }
      const detail = summarizeNpmError(stderr, stdout)
      finish(new Error(detail || `npm ${args[0]} exited with ${code ?? signal ?? 'no status'}`))
    })

    timeout = setTimeout(() => {
      if (settled) return
      timedOut = true
      killProcessTree(child, () => {
        const detail = summarizeNpmError(stderr, stdout)
        const message = `npm ${args[0]} timed out after ${timeoutMs}ms`
        finish(new Error(detail ? `${message}\n${detail}` : message))
      })
    }, timeoutMs)
  })
}

/** Extract concise npm error lines instead of flooding Settings with 4 KB of `npm http` noise. */
export function summarizeNpmError(stderr: string, stdout = ''): string {
  const raw = stderr.trim() || stdout.trim()
  if (!raw) return ''
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const errorLines = lines.filter((line) =>
    /^npm (?:error|ERR!)\b/i.test(line) &&
    !/^npm (?:error|ERR!)\s*$/i.test(line) &&
    !/A complete log of this run can be found/i.test(line)
  )
  const chosen = errorLines.length > 0
    ? errorLines.slice(0, 4)
    : lines.filter((line) => !/^npm (?:http|notice|verb|timing|sill)\b/i.test(line)).slice(-4)
  const text = (chosen.length > 0 ? chosen : lines.slice(-3)).join('\n')
  return text.length > 500 ? `${text.slice(0, 499)}…` : text
}

/**
 * Install a Pi CLI package through npm.
 *
 * npm does not print a determinate download bar when it has no TTY, so the
 * progress below follows the work it reports (`npm http` fetches) and fills
 * the remaining time with a bounded timer. The caller reports completion after
 * checking the installed executable.
 */
async function runNpmInstall(
  cwd: string,
  pkg: string,
  onProgress?: (progress: PiCliUpgradeProgress) => void
): Promise<void> {
  let percent = 3
  let downloads = 0
  const report = (stage: PiCliUpgradeProgress['stage'], next: number): void => {
    percent = Math.max(percent, Math.min(99, Math.round(next)))
    onProgress?.({ stage, percent })
  }
  report('preparing', percent)

  const onOutput = (chunk: string): void => {
    // A single chunk can contain many npm http lines; count them rather
    // than waiting for the buffered exec callback at the end.
    const fetches = chunk.match(/npm http (?:fetch|cache)/g)?.length ?? 0
    if (fetches > 0) {
      downloads += fetches
      report('downloading', 10 + Math.min(70, downloads * 2))
    }
  }

  // npm can spend a long time in reify without another http line. One
  // percent per second keeps the bar alive while staying below completion.
  const timer = setInterval(() => {
    if (percent >= 95) return
    report(percent < 20 ? 'preparing' : 'downloading', percent + 1)
  }, 1_000)

  try {
    // Saved, not `--no-save`: an upgrade that only wrote node_modules would be
    // undone by the next `npm install` in this checkout, because package.json
    // and the lockfile would still pin the old version. The manifest is what
    // this app depends on, so it moves with the install.
    //
    // A first install in a packaged app has no warm cache and has to download
    // the package's whole dependency tree; the 3 minutes measured on a cold
    // registry is exactly the old 180 s budget, which would have cut the one
    // install the reader asked for.
    // Pin the local prefix because npm searches parent folders for a project
    // when the version's installation directory is empty.
    await runNpmCommand(
      ['install', `--prefix=${cwd}`, '--global=false', '--package-lock=true', '--loglevel=http', pkg],
      cwd,
      600_000,
      onOutput
    )
  } finally {
    clearInterval(timer)
  }
}

/**
 * Install a newer bundled CLI into the app's data folder.
 *
 * A packaged app must not install into its own files: npm reifies the project
 * it is given, so pointed at `app.asar.unpacked` it would remove every package
 * that project does not declare — including the `node-pty` native binary and
 * the qjs/jiti copies the app itself loads. The overlay is an isolated npm
 * project, and the app's record of which CLI to launch is switched only after
 * that exact file runs and prints the requested version.
 *
 * npm is the slow part and runs before the agent is taken offline: the running
 * conversations keep the CLI that is already installed. Only the record write
 * needs maintenance, because that is the moment a new process would start on a
 * different copy. A previous attempt that installed the tree and then found
 * active work is reused instead of downloading the same version again.
 */
async function installBundledPiCliOverlay(
  version: string,
  sendProgress: (progress: PiCliUpgradeProgress) => void,
  supervisor: IpcContext['supervisor']
): Promise<UpgradeResult> {
  if (!isPiCliOverlayVersion(version)) {
    throw new Error('The Pi CLI update is not a valid version.')
  }
  const site = piCliOverlaySite(version)
  const entry = piCliOverlayEntry(site)
  const active = readPiCliOverlay()?.version === version
  const verified = path.join(site, '.verified')
  const reusable = active || (existsSync(verified) && existsSync(entry) && piCliVersionAtEntry(entry) === version)
  if (!reusable) clearUnavailablePiCliOverlay(version)
  try {
    if (!reusable) {
      // npm can leave a matching manifest and entry behind before it finishes.
      // Invalidate any previous verification before changing the tree.
      try {
        await unlink(verified)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      removePiCliOverlaySite(version)
      mkdirSync(site, { recursive: true })
      sendProgress({ stage: 'preparing', percent: 0 })
      try {
        await runNpmInstall(site, `${PI_CLI_PACKAGE_NAME}@${version}`, sendProgress)
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)
        if (/ENOENT/.test(message) && /\bnpm\b/i.test(message)) {
          throw new Error('Updating the built-in Pi CLI needs npm. Install Node.js, then try again.', { cause: err })
        }
        throw err
      }
      if (!existsSync(entry) || piCliVersionAtEntry(entry) !== version) {
        throw new Error('The bundled Pi CLI could not be found after installation.')
      }
    }

    sendProgress({ stage: 'installing', percent: 99 })
    const probe = await runPiCli(['--version'], {
      cwd: app.getPath('userData'),
      customPiPath: entry,
      allowDuringMaintenance: true
    })
    const probed = probe.stdout.trim()
    if (probe.code !== 0 || !probed) {
      throw new Error('The bundled Pi CLI could not start after installation.')
    }
    if (probed !== version) {
      throw new Error(`Expected Pi CLI ${version} after installation, but found ${probed}.`)
    }
    if (!active) await writeFile(verified, '')
  } catch (error) {
    if (!active) {
      await unlink(verified).catch(() => {})
      removePiCliOverlaySite(version)
    }
    throw error
  }

  const finishMaintenance = await beginBundledPiCliMaintenance()
  let prepared = false
  try {
    prepared = await supervisor.prepareForCliUpgrade()
    if (!prepared) {
      return { success: false, error: 'Finish or stop active Pi work before upgrading the CLI.' }
    }
    activatePiCliOverlay(version)
    forgetPiLaunchCache()
    // The record now names this version; every older overlay is unreachable
    // and each one is a full npm tree.
    prunePiCliOverlaySites(version)
    sendProgress({ stage: 'installing', percent: 100 })
    return { success: true, version }
  } finally {
    if (prepared) supervisor.finishCliUpgrade()
    finishMaintenance()
  }
}

/** The theme a development flag forces for this run, if any. */
function forcedTheme(): 'light' | 'dark' | 'system' | undefined {
  const value = process.env.PI_DESKTOP_THEME
  return value === 'light' || value === 'dark' || value === 'system' ? value : undefined
}

async function exportDestinationVersion(target: string): Promise<string | undefined> {
  try {
    const { dev, ino, size, mtimeNs, ctimeNs } = await lstat(target, { bigint: true })
    return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * Time every IPC handler when `PI_DESKTOP_IPC_TRACE=1`.
 *
 * A launch's own work is a handful of IPC calls whose cost is invisible from the
 * renderer — the first conversation open waits on whichever handler is running.
 * This prints every handler that took a millisecond or more, with the caller's
 * channel, so a launch reads as a timeline instead of a guess. It costs one
 * branch per call when the flag is absent.
 */
function traceIpcHandlers(): void {
  if (process.env.PI_DESKTOP_IPC_TRACE !== '1') {
    ipcMain.handle('dev:traceMark', () => null)
    return
  }
  type Handler = (event: unknown, ...args: unknown[]) => unknown
  const original = ipcMain.handle.bind(ipcMain)
  const traced = (channel: string, listener: Handler): void => {
    original(channel, async (event: unknown, ...args: unknown[]) => {
      const started = process.hrtime.bigint()
      try {
        return await listener(event, ...args)
      } finally {
        const elapsed = process.hrtime.bigint() - started
        const ms = Number(elapsed) / 1e6
        // The start offset is monotonic since the process began, so the trace
        // reads as a timeline as well as a per-channel total.
        if (ms >= 1) process.stderr.write(`[ipc] ${channel} ${ms.toFixed(1)} ${Number(started / 1_000_000n)}\n`)
      }
    })
  }
  ;(ipcMain as unknown as { handle: typeof traced }).handle = traced
  // A measurement harness needs one point in this process's own clock that says
  // where the action it drives starts: the renderer calls this, the line lands in
  // the trace, and the handlers after its offset are the action's.
  original('dev:traceMark', () => {
    process.stderr.write(`[ipc] mark 0 ${Number(process.hrtime.bigint() / 1_000_000n)}\n`)
    return null
  })
}

export function registerIpc(context: IpcContext): void {
  traceIpcHandlers()
  const { supervisor, settings, getWindow, terminals } = context

  /**
   * What the system fallback of `openFile` may hand to the OS, by extension.
   *
   * `shell.openPath` executes rather than opens on Windows — `.exe`, `.bat`,
   * `.cmd`, `.msi`, `.lnk` and more — so being inside the project is not
   * enough: a renderer path that resolved to one of those would run it. An
   * allow-list of the documents and pictures this app opens externally means
   * no executable type has to be enumerated to be refused. The configured
   * editor is not bound by it: `launchEditor` hands the file to an editor as
   * an argument, so it never runs the file.
   */
  const OPEN_PATH_DOCUMENT_EXTENSIONS = new Set(['.md', '.markdown', '.html', '.htm'])
  const OPEN_PATH_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif'])
  /** The system fallback's refusal; the viewer's door says what to do about it. */
  const OPEN_FILE_NEEDS_EDITOR = 'This file cannot be opened here.'

  const openFile = async (target: string): Promise<string> => {
    // Exported HTML conversations should open rendered in the system browser
    // rather than as raw HTML source inside the configured code editor.
    if (/\.html?$/i.test(target)) return shell.openPath(target)
    const opener = settings.get().defaultFileOpener
    if (
      (opener === 'vscode' || opener === 'cursor' || opener === 'windsurf') &&
      (await launchEditor(opener, target))
    ) return ''
    const ext = path.extname(target).toLowerCase()
    if (!OPEN_PATH_DOCUMENT_EXTENSIONS.has(ext) && !OPEN_PATH_IMAGE_EXTENSIONS.has(ext)) {
      return OPEN_FILE_NEEDS_EDITOR
    }
    return shell.openPath(target)
  }
  const workspaceMutations = new Map<string, Promise<unknown>>()
  const exportingPaths = new Set<string>()
  const MAX_REMEMBERED_EXPORT_PATHS = 64
  const exportedDocumentPaths = new Set<string>()
  const rememberExportedDocument = async (target: string): Promise<void> => {
    let realTarget: string
    try {
      realTarget = await realpath(target)
    } catch {
      return
    }
    const key = workspacePathKey(realTarget)
    if (exportedDocumentPaths.has(key)) exportedDocumentPaths.delete(key)
    exportedDocumentPaths.add(key)
    while (exportedDocumentPaths.size > MAX_REMEMBERED_EXPORT_PATHS) {
      const oldest = exportedDocumentPaths.values().next().value
      if (oldest === undefined) break
      exportedDocumentPaths.delete(oldest)
    }
  }
  const resolveExportedDocumentPath = async (target: string): Promise<string | null> => {
    if (!path.isAbsolute(target)) return null
    try {
      // Refuse symlinks at the target location itself so an exported path
      // swapped out for a link cannot pivot `shell:openPath` elsewhere.
      const linkInfo = await lstat(target)
      if (!linkInfo.isFile()) return null
      const realTarget = await realpath(target)
      if (!exportedDocumentPaths.has(workspacePathKey(realTarget))) return null
      const fileInfo = await stat(realTarget)
      return fileInfo.isFile() ? realTarget : null
    } catch {
      return null
    }
  }
  let piCliUpgradeInFlight: Promise<UpgradeResult> | null = null
  let appUpdateInFlight: Promise<UpgradeResult> | null = null
  // One download at a time, remembered with its version so an install request
  // can wait for the very download it needs instead of starting a second one.
  let appDownloadInFlight: { version: string; result: Promise<UpgradeResult> } | null = null
  /** Where the verified installer and its record live between runs. */
  const updatesDirectory = (): string => path.join(app.getPath('userData'), 'updates')
  const serializeWorkspaceMutation = <T>(targetPath: string, operation: () => T | Promise<T>): Promise<T> => {
    const key = workspacePathKey(targetPath)
    const previous = workspaceMutations.get(key) ?? Promise.resolve()
    const result = previous.then(operation, operation)
    const settled = result.then(() => undefined, () => undefined)
    workspaceMutations.set(key, settled)
    void settled.then(() => {
      if (workspaceMutations.get(key) === settled) workspaceMutations.delete(key)
    })
    return result
  }
  const stopWorkspaceProcesses = async (cwd: string): Promise<void> => {
    const results = await Promise.allSettled([supervisor.stopCwd(cwd), terminals.disposeCwd(cwd)])
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failure) throw failure.reason
  }
  // Large sessions are searched through an index kept beside the app's data,
  // never inside the user's project folder.
  configureSessionSearchIndex(path.join(app.getPath('userData'), 'session-search-index'))
  // The conversation index survives a restart, so the first listing of a launch
  // reads one `lstat` a conversation instead of parsing the whole library.
  configureSessionIndexSnapshot(path.join(app.getPath('userData'), 'session-index.json'))
  // The Usage page's per-file reading is small (a record per billed message, not
  // per byte) and keyed like the index above, so it survives a restart too.
  configureUsageIndex(path.join(app.getPath('userData'), 'usage-index.json'))
  // The catalog is server-rendered and slow when cold; its last pages survive
  // a restart so the desk page can paint before the network answers.
  configurePiCatalogCache(path.join(app.getPath('userData'), 'marketplace-catalog.json'))
  // The shop's primary source is the npm-derived index; it is megabytes and
  // rebuilt daily, so the reading survives a restart like the pages above.
  configureNpmCatalogCache(path.join(app.getPath('userData'), 'npm-catalog.json'))
  // npm's own answer about a package (licence, README, the `pi` manifest) is
  // fetched when its details sheet opens and kept beside the catalog pages.
  configureNpmDetailsCache(path.join(app.getPath('userData'), 'marketplace-details.json'))
  // Stat-validated skill commands survive restarts so `/` and `+` skip cold CLI spawns.
  configureSkillCommandsCache(path.join(app.getPath('userData'), 'skill-catalog-cache.json'))
  // Keep one fresh standby Pi process warm for subsequent new conversations,
  // subject to the supervisor's free-memory and idle-runtime guards.
  supervisor.configureStandbyReplenisher?.({
    buildOptions: () => buildStandbyBootOptions(context)
  })
  // Session timing samples are measured in the renderer and kept there in
  // `localStorage`, which Chromium scopes by page origin — the Vite dev server
  // and the built (`file://`) app cannot see each other's records. This file is
  // the union both launch modes read and write, which is what keeps the TTFT
  // reading (it has no transcript fallback) from vanishing when the launch mode
  // changes between runs.
  const sessionTiming = configureSessionTimingStore(
    path.join(app.getPath('userData'), 'session-timing.json')
  )
  registerProviderIpc(context)

  // The tray menu lists conversations the renderer knows about (including
  // live chats Pi has not flushed yet). Rebuild the native menu on each push.
  ipcMain.on('tray:conversations', (_event, list: unknown) => {
    const clean: TrayConversation[] = []
    if (Array.isArray(list)) {
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const entry = item as Partial<TrayConversation>
        if (typeof entry.key !== 'string' || typeof entry.title !== 'string') continue
        clean.push({
          key: entry.key,
          title: entry.title.slice(0, 80),
          isStreaming: entry.isStreaming === true
        })
      }
    }
    setTrayConversations(clean)
  })

  ipcMain.handle('model-catalog:thinking-levels', (_event, provider: unknown, modelId: unknown) =>
    getModelThinkingLevels(typeof provider === 'string' ? provider : '', typeof modelId === 'string' ? modelId : '')
  )

  // A terminal is a real PTY, not a conversation: its output goes straight to
  // the drawer and never into Pi's message stream.
  ipcMain.handle('terminal:create', async (_event, options: TerminalCreateOptions) => {
    await terminals.waitForDisposal()
    if (isQuitting()) throw new Error('The app is shutting down')
    return terminals.create({
      ...options,
      cwd: resolveTerminalCwd(context, options?.cwd),
      shell: options?.shell || settings.get().terminalShell
    })
  })
  ipcMain.handle('terminal:write', (_event, id: string, data: string) => terminals.write(id, data))
  ipcMain.handle('terminal:resize', (_event, id: string, cols: number, rows: number) =>
    terminals.resize(id, cols, rows)
  )
  ipcMain.handle('terminal:kill', (_event, id: string) => terminals.kill(id))
  ipcMain.on('terminal:ack', (_event, id: unknown, sequence: unknown) => {
    if (typeof id !== 'string' || typeof sequence !== 'number' || !Number.isSafeInteger(sequence)) return
    terminals.acknowledgeOutput(id, sequence)
  })

  ipcMain.handle('app:info', async (_event, options?: { includePiVersion?: boolean }): Promise<AppInfo> => {
    const current = settings.get()
    const launch = resolvePiLaunch(current.piPath)
    const version = options?.includePiVersion === false ? undefined : await piVersion(current.piPath)
    return {
      // `npm_package_version` only exists when npm launched the app; a
      // packaged build reads the version it was built with instead.
      version: process.env.npm_package_version ?? app.getVersion() ?? '0.8.0',
      electron: process.versions.electron,
      node: process.versions.node,
      platform: process.platform,
      isPackaged: app.isPackaged,
      appUpdateSupported: supportsAppUpdate(app.isPackaged, process.platform, process.execPath),
      pi: {
        source: launch.source,
        command: launch.command || undefined,
        args: launch.prefixArgs.length ? launch.prefixArgs : undefined,
        display: launch.display,
        version
      },
      sessionRoot: resolveSessionRoot(current.externalChatFolder),
      projectlessRoot: projectlessPath(),
      forcedTheme: forcedTheme()
    }
  })

  ipcMain.handle('app:emojiFont', (): Promise<Uint8Array | null> => readEmojiFont())

  ipcMain.handle('dialog:pickDirectory', async (_event, defaultPath?: string): Promise<string | null> => {
    try {
      const window = getWindow()
      const result = window && !window.isDestroyed()
        ? await dialog.showOpenDialog(window, {
            title: 'Select folder',
            defaultPath: defaultPath || undefined,
            properties: ['openDirectory', 'createDirectory']
          })
        : await dialog.showOpenDialog({
            title: 'Select folder',
            defaultPath: defaultPath || undefined,
            properties: ['openDirectory', 'createDirectory']
          })
      if (result.canceled || !result.filePaths.length) return null
      return result.filePaths[0]
    } catch {
      return null
    }
  })

  // The Pi CLI is a file, not a folder: a Windows shim (`.cmd`, `.bat`), a
  // native executable, or the CLI script of a checkout. The filter names those
  // shapes but All files stays available, because a checkout entry has no
  // extension and a reader may point at any launcher. The main process only
  // hands back the chosen path; `settings:patch` still refuses a non-absolute
  // value, and `resolvePiLaunch` decides whether it can start.
  ipcMain.handle('dialog:pickPiCli', async (_event, defaultPath?: string): Promise<string | null> => {
    const options: Electron.OpenDialogOptions = {
      title: 'Select the Pi CLI',
      defaultPath: defaultPath || undefined,
      properties: ['openFile'],
      filters: [
        { name: 'Pi CLI', extensions: ['exe', 'cmd', 'bat', 'js', 'mjs', 'cjs'] },
        { name: 'All files', extensions: ['*'] }
      ]
    }
    try {
      const window = getWindow()
      const result = window && !window.isDestroyed()
        ? await dialog.showOpenDialog(window, options)
        : await dialog.showOpenDialog(options)
      if (result.canceled || !result.filePaths.length) return null
      return result.filePaths[0]
    } catch {
      return null
    }
  })

  // One dialog for every file the composer can take. Windows cannot select
  // files and folders together, so folders stay on the @ picker. Pictures are
  // read here because the user just chose them, including files outside the
  // workspace; anything else is handed back as a path.
  ipcMain.handle('dialog:pickFiles', async (
    _event,
    defaultPath?: string,
    requestedImageBudgetBytes?: number,
    pickOptions?: PickFilesOptions
  ): Promise<PickedFile[]> => {
    const imagesOnly = Boolean(pickOptions && typeof pickOptions === 'object' && pickOptions.imagesOnly === true)
    const options: Electron.OpenDialogOptions = {
      title: imagesOnly ? 'Add reference images' : 'Add files',
      defaultPath: defaultPath || undefined,
      properties: ['openFile', 'multiSelections'],
      ...(imagesOnly ? { filters: [{ name: 'Images', extensions: [...IMAGE_EXTENSIONS] }] } : {})
    }
    let result: Electron.OpenDialogReturnValue
    try {
      const window = getWindow()
      result = window && !window.isDestroyed()
        ? await dialog.showOpenDialog(window, options)
        : await dialog.showOpenDialog(options)
    } catch {
      return []
    }
    if (result.canceled) return []
    const picked: PickedFile[] = []
    const imageBudgetBytes = Number.isFinite(requestedImageBudgetBytes)
      ? Math.min(Math.max(Math.floor(requestedImageBudgetBytes as number), 0), MAX_COMPOSER_IMAGE_BYTES)
      : MAX_COMPOSER_IMAGE_BYTES
    let inlineImageBytes = 0
    for (const file of result.filePaths) {
      const mimeType = IMAGE_MIME[path.extname(file).toLowerCase()]
      if (!mimeType) {
        if (!imagesOnly) picked.push({ kind: 'path', path: file })
        continue
      }
      try {
        const remainingImageBytes = imageBudgetBytes - inlineImageBytes
        const bytes = remainingImageBytes > 0
          ? await readImageBytes(file, Math.min(MAX_IMAGE_DATA_BYTES, remainingImageBytes))
          : null
        if (!bytes) picked.push({ kind: 'path', path: file })
        else {
          inlineImageBytes += bytes.length
          picked.push({ kind: 'image', data: bytes.toString('base64'), mimeType, path: file })
        }
      } catch {
        picked.push({ kind: 'path', path: file })
      }
    }
    return picked
  })

  ipcMain.handle(
    'app:setTheme',
    (_event, theme: 'dark' | 'light', colors?: { color: string; symbolColor: string }) => {
      if (theme === 'dark' || theme === 'light') setTrayTheme(theme)
      const window = getWindow()
      if (!window || window.isDestroyed() || process.platform === 'darwin') return
      // Fall back to the theme default when the renderer could not resolve a
      // concrete colour (first paint, or a platform without a title bar overlay).
      const fallback = theme === 'light'
        ? { color: '#f3f3f3', symbolColor: '#686868' }
        : { color: '#111317', symbolColor: '#9da4b2' }
      const hex = (value?: string) => (value && /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value.trim()) ? value.trim() : undefined)
      try {
        // Keep the native window controls in step with the app chrome.
        window.setTitleBarOverlay({
          color: hex(colors?.color) ?? fallback.color,
          symbolColor: hex(colors?.symbolColor) ?? fallback.symbolColor,
          // Same as --titlebar-h in tokens.css.
          height: 36
        })
        if (process.env.PI_DESKTOP_SCREENSHOT) {
          // The overlay is drawn outside the web content, so a screenshot cannot
          // show it — this is the only way to see what the strip was told to use.
          console.log(
            `[pi-desktop] title bar overlay ${theme} ${hex(colors?.color) ?? fallback.color}/${
              hex(colors?.symbolColor) ?? fallback.symbolColor
            }`
          )
        }
      } catch {
        /* the platform may not support a title bar overlay */
      }
    }
  )

  ipcMain.handle('app:setWindowClosable', (_event, closable: boolean) => {
    const window = getWindow()
    if (!window || window.isDestroyed()) return
    try {
      // Native title-bar buttons are drawn over the web content (Windows) or as
      // traffic lights (macOS), so a modal scrim cannot intercept their clicks.
      // Only close is gated: a full-window layer is waiting on an answer, and
      // closing the window would hide the surface that can give it. Minimize
      // and maximize are left alone — moving the window aside never abandons a
      // dialog, and greying them out made the window impossible to minimize
      // whenever a settings or confirm page was open.
      window.setClosable(closable)
    } catch {
      /* the platform may not expose these toggles */
    }
  })

  const ALLOWED_EDIT_COMMANDS = new Set<AppEditCommand>([
    'undo',
    'redo',
    'cut',
    'copy',
    'paste',
    'delete',
    'selectAll'
  ])

  ipcMain.handle('app:editCommand', (event, command: unknown) => {
    if (typeof command !== 'string' || !ALLOWED_EDIT_COMMANDS.has(command as AppEditCommand)) return
    const sender = event.sender
    if (!sender || sender.isDestroyed()) return
    switch (command as AppEditCommand) {
      case 'undo':
        sender.undo()
        break
      case 'redo':
        sender.redo()
        break
      case 'cut':
        sender.cut()
        break
      case 'copy':
        sender.copy()
        break
      case 'paste':
        sender.paste()
        break
      case 'delete':
        sender.delete()
        break
      case 'selectAll':
        sender.selectAll()
        break
    }
  })

  ipcMain.handle('app:getSystemFonts', async (): Promise<string[]> => {
    return querySystemFonts()
  })

  /**
   * What an app-release answer means for the stored snapshot and the download.
   *
   * Two doors ask for the app release, and both must leave the same state
   * behind: the full check the manual entries use, and the GitHub-only one the
   * automatic schedule uses about once an hour (see `APP_UPDATE_RECHECK_MS`).
   * `piCli` is the half a full check answered; without one the snapshot keeps the
   * CLI reading it already had instead of dropping what nothing replaced.
   */
  const rememberAppRelease = (status: VersionItemStatus, piCli?: VersionItemStatus): void => {
    if (status.error) return
    const userDataDir = app.getPath('userData')
    // An answer this launch: remember when, so the next launch inside the
    // recheck window asks nothing (see `App.tsx`).
    noteUpdateCheckStamp(userDataDir, 'app')
    // A check that reached the network leaves a reading on disk, so a restart on
    // an offline machine still shows the release it found yesterday. A failed
    // check writes nothing: the stored reading stays the last good one.
    if (status.hasUpdate) {
      persistAppReleaseUpdateState(userDataDir, status, piCli)
      // The release moved on (or this is the first check after a restart): an
      // installer for another release is not what the reader will install.
      if (status.latest && !appDownloadInFlight && !appUpdateInFlight) {
        pruneDownloadedInstaller(updatesDirectory(), status.latest)
      }
      return
    }
    // The running version is the newest one, so there is nothing to remember —
    // and nothing left to install.
    clearUpdateState(userDataDir)
    if (!appDownloadInFlight && !appUpdateInFlight) {
      clearDownloadedInstaller(updatesDirectory())
      // A check that reached the network is also where a staging folder a killed
      // download left behind is swept, even with nothing to install.
      clearStaleDownloads(updatesDirectory())
    }
  }

  const rememberPiCliRelease = (piCli: VersionItemStatus): void => {
    persistPiCliUpdateState(app.getPath('userData'), app.getVersion(), piCli)
  }

  ipcMain.handle('app:checkUpdate', async (): Promise<VersionCheckResult> => {
    const piPath = settings.get().piPath
    const currentAppVersion = app.getVersion()
    // The CLI half is the same reading the dedicated channel reports; asking
    // for it here keeps one check able to answer both, for the About page's
    // manual entry points. The two run together: neither answer depends on the
    // other, and a slow registry lookup must not hold the app release back.
    const [piCliStatus, appStatus] = await Promise.all([
      checkPiCliVersion(piPath),
      checkAppVersion(currentAppVersion)
    ])

    rememberAppRelease(appStatus, piCliStatus)
    if (!piCliStatus.error && piCliStatus.latest !== undefined) {
      noteUpdateCheckStamp(app.getPath('userData'), 'piCli')
    }

    return {
      app: appStatus,
      piCli: piCliStatus
    }
  })

  // The app release on its own: one GitHub read, no agent spawn. This is what
  // the automatic schedule asks, so it must stay cheap enough to run hourly.
  ipcMain.handle('app:checkAppUpdate', async (): Promise<VersionItemStatus> => {
    const status = await checkAppVersion(app.getVersion())
    rememberAppRelease(status)
    return status
  })

  // The bundled CLI on its own: no GitHub request and no app-release reading.
  // The renderer schedules this one whatever the reader chose about automatic
  // app updates — the CLI is the agent this app drives, and its version is
  // checked on its own. When a snapshot for the running app is already on disk,
  // refresh its `piCli` half so a later launch does not restore stale CLI state.
  ipcMain.handle('app:checkPiCliUpdate', (): Promise<VersionItemStatus> => {
    return checkPiCliVersion(settings.get().piPath).then((status) => {
      // An answer is worth remembering; a failure is not (the next launch asks).
      if (!status.error) {
        rememberPiCliRelease(status)
        if (status.latest !== undefined) {
          noteUpdateCheckStamp(app.getPath('userData'), 'piCli')
        }
      }
      return status
    })
  })

  // When each automatic check last answered. The renderer seeds its schedules
  // from these, so a launch minutes after the last one does not fetch again.
  ipcMain.handle('app:updateCheckStamps', () => readUpdateCheckStamps(app.getPath('userData')))

  // The reading kept from the last check that reached the network. The
  // renderer reads it once at startup, before its own check answers, so the
  // update notice is there even when the machine is offline.
  ipcMain.handle('app:updateState', (): UpdateState | null => {
    // The reading is only offered when it still applies to the version that
    // is running now: after an update the stored release is the one already
    // installed, so restoring it would claim an update that does not exist.
    return readUpdateStateForVersion(app.getPath('userData'), app.getVersion())
  })

  // Downloading is separate from installing: a release can arrive in the
  // background while the app keeps working, and the finished installer waits
  // for the reader to restart. No task is interrupted to fetch a file.
  ipcMain.handle('app:downloadUpdate', async (_event, version: unknown): Promise<UpgradeResult> => {
    if (typeof version !== 'string' || version.length > 64 || !/^\d+\.\d+\.\d+$/.test(version)) {
      return { success: false, error: 'The requested app update is not a newer release.' }
    }
    if (!supportsAppUpdate(app.isPackaged, process.platform, process.execPath)) {
      return { success: false, error: 'Automatic updates are available in the Windows installer version.' }
    }
    if (appUpdateInFlight) return { success: false, error: 'An update is already being installed.' }
    if (appDownloadInFlight) {
      return appDownloadInFlight.version === version
        ? appDownloadInFlight.result
        : { success: false, error: 'Another update is still downloading.' }
    }
    const result = (async (): Promise<UpgradeResult> => {
      try {
        if (!isNewerVersion(version, app.getVersion())) {
          throw new Error('The requested app update is not a newer release.')
        }
        const onProgress = (progress: AppUpdateProgress): void => {
          sendToWindow(getWindow(), 'app:updateProgress', progress)
        }
        await downloadAppInstaller(version, {
          currentVersion: app.getVersion(),
          arch: process.arch,
          directory: updatesDirectory(),
          onProgress
        })
        return { success: true, version }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) }
      }
    })()
    appDownloadInFlight = { version, result }
    try {
      return await result
    } finally {
      if (appDownloadInFlight?.result === result) appDownloadInFlight = null
    }
  })

  // The installer kept from an earlier download. The renderer reads it at
  // startup, so the icon offers "restart to install" before any check answers.
  ipcMain.handle('app:downloadedUpdate', (): DownloadedAppUpdate | null => {
    const downloaded = readDownloadedInstaller(updatesDirectory(), app.getVersion())
    if (!downloaded) return null
    return downloaded.bytes !== undefined
      ? { version: downloaded.version, bytes: downloaded.bytes }
      : { version: downloaded.version }
  })

  ipcMain.handle('app:installUpdate', async (_event, version: unknown): Promise<UpgradeResult> => {
    if (appUpdateInFlight) return appUpdateInFlight
    const pendingDownload = appDownloadInFlight
    if (pendingDownload && pendingDownload.version !== version) {
      // The background download for this release is the one to install; a
      // download for another release has to finish or be stopped first.
      return { success: false, error: 'Another update is still downloading.' }
    }
    const operation = (async (): Promise<UpgradeResult> => {
      let finishMaintenance: (() => void) | undefined
      let prepared = false
      let restarting = false
      try {
        if (pendingDownload) {
          const download = await pendingDownload.result
          if (!download.success) return download
        }
        if (!supportsAppUpdate(app.isPackaged, process.platform, process.execPath)) {
          throw new Error('Automatic updates are available in the Windows installer version.')
        }
        if (typeof version !== 'string' || version.length > 64 || !/^\d+\.\d+\.\d+$/.test(version) || !isNewerVersion(version, app.getVersion())) {
          throw new Error('The requested app update is not a newer release.')
        }
        const onProgress = (progress: AppUpdateProgress): void => {
          sendToWindow(getWindow(), 'app:updateProgress', progress)
        }
        // Download first, then take the agent offline. The transfer can take
        // minutes; stopping every idle Pi runtime and blocking the bundled CLI
        // before the bytes exist left the app without an agent for all of it —
        // and with nothing to show for it if the download failed. Only the
        // launch needs the windows closed.
        // A bad cache is downloaded again while this operation has exclusive
        // access to the installer.
        const installer = await downloadAppInstaller(version, {
          currentVersion: app.getVersion(),
          arch: process.arch,
          directory: updatesDirectory(),
          onProgress
        })
        finishMaintenance = await beginBundledPiCliMaintenance()
        prepared = await supervisor.prepareForCliUpgrade()
        if (!prepared) throw new Error('Finish or stop active tasks before updating Pi Desktop.')
        onProgress({ version, stage: 'installing', percent: 100 })
        await launchAppInstaller(installer)
        restarting = true
        // Return the IPC result before the normal shutdown path closes the window.
        setImmediate(() => app.quit())
        // The installer runs detached, so this process has no reason to stay
        // alive: a shutdown that cannot finish (a locked file, a child that will
        // not exit) used to leave the app sitting on a "restarting" screen for
        // good. Leave within a few seconds either way.
        setTimeout(() => {
          console.error('[pi-desktop] update shutdown timed out; exiting so the installer can take over')
          process.exit(0)
        }, 15_000).unref()
        return { success: true, version }
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) }
      } finally {
        if (!restarting) {
          if (prepared) supervisor.finishCliUpgrade()
          finishMaintenance?.()
        }
      }
    })()
    appUpdateInFlight = operation
    let result: UpgradeResult | undefined
    try {
      result = await operation
      return result
    } finally {
      // A successful launch owns the installer until this process shuts down.
      if (!result?.success) appUpdateInFlight = null
    }
  })

  ipcMain.handle('app:upgradePiCli', async (event): Promise<UpgradeResult> => {
    if (piCliUpgradeInFlight) return piCliUpgradeInFlight
    const operation = (async (): Promise<UpgradeResult> => {
      try {
        const piPath = settings.get().piPath
        if (resolvePiLaunch(piPath).source !== 'bundled') {
          return { success: false, error: 'The selected Pi CLI is managed outside this app.' }
        }
        const latestPiCliVersion = await fetchLatestPiCliVersion()
        const sendProgress = (progress: PiCliUpgradeProgress): void => {
          sendToWindow(BrowserWindow.fromWebContents(event.sender), 'app:piCliUpgradeProgress', progress)
        }
        // A packaged app cannot reify the directory it shipped: npm removes
        // every package the given project does not declare, and the app's
        // unpacked tree also holds packages the app itself loads. The newer
        // CLI therefore lives in the app's data folder and is launched from
        // there; the installer's files are never written to.
        let result: UpgradeResult
        if (app.isPackaged) {
          result = await installBundledPiCliOverlay(latestPiCliVersion, sendProgress, supervisor)
        } else {
          const cwd = app.getAppPath()
          const finishCliMaintenance = await beginBundledPiCliMaintenance()
          let supervisorPrepared = false
          try {
            const ready = await supervisor.prepareForCliUpgrade()
            if (!ready) {
              return { success: false, error: 'Finish or stop active Pi work before upgrading the CLI.' }
            }
            supervisorPrepared = true
            await runNpmInstall(cwd, `${PI_CLI_PACKAGE_NAME}@${latestPiCliVersion}`, sendProgress)
            if (resolvePiLaunch(piPath).source !== 'bundled') {
              throw new Error('The bundled Pi CLI could not be found after installation.')
            }
            const installed = await runPiCli(['--version'], { cwd, customPiPath: piPath, allowDuringMaintenance: true })
            const updatedVersion = installed.stdout.trim()
            if (installed.code !== 0 || !updatedVersion) {
              throw new Error('The bundled Pi CLI could not start after installation.')
            }
            if (updatedVersion !== latestPiCliVersion) {
              throw new Error(`Expected Pi CLI ${latestPiCliVersion} after installation, but found ${updatedVersion}.`)
            }
            forgetPiLaunchCache()
            sendProgress({ stage: 'installing', percent: 100 })
            result = { success: true, version: updatedVersion }
          } finally {
            if (supervisorPrepared) supervisor.finishCliUpgrade()
            finishCliMaintenance()
          }
        }
        if (result.success && result.version) {
          rememberPiCliRelease({
            current: result.version,
            latest: result.version,
            hasUpdate: false
          })
          noteUpdateCheckStamp(app.getPath('userData'), 'piCli')
        }
        return result
      } catch (err: unknown) {
        return { success: false, error: err instanceof Error ? err.message : String(err) }
      }
    })()
    piCliUpgradeInFlight = operation
    try {
      return await operation
    } finally {
      if (piCliUpgradeInFlight === operation) piCliUpgradeInFlight = null
    }
  })

  ipcMain.handle('app:openReleasePage', async (): Promise<UpgradeResult> => {
    try {
      await shell.openExternal(APP_RELEASE_PAGE_URL)
      return { success: true }
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  // Settings writes take an interprocess lock. Waiting for another instance
  // asynchronously keeps the window responsive when one holds it (the store's
  // own sync spin then only has to cover the race with the write). A test
  // harness may hand the handlers a partial settings double, so the wait is
  // optional: it is a scheduling optimisation, not a correctness requirement.
  const waitForSettingsLock = async (): Promise<void> => {
    await settings.waitForLock?.()
  }

  /**
   * The reserved roots a project may not claim: a filesystem root, the
   * app-owned chats folder, or this app's own data folder.
   *
   * Both doors into the project list run this — `workspaces:add` (the picker
   * and the folder drop) and `settings:patch` (the Project dialog) — because a
   * guard the other door can skip is not a guard. A folder that has gone is
   * judged by the spelling it was given here; `workspaces:add` is the door
   * that also requires it to exist.
   */
  const assertProjectRootUnreserved = async (rawPath: string): Promise<void> => {
    const dir = path.resolve(rawPath)
    if (path.dirname(dir) === dir) {
      throw new Error('A filesystem root cannot be opened as a project.')
    }
    let realDir = dir
    try {
      realDir = await realpath(dir)
    } catch {
      /* a missing folder is still judged by the name that was handed in */
    }
    if (path.dirname(realDir) === realDir) {
      throw new Error('A filesystem root cannot be opened as a project.')
    }
    const reservedRoots = [...allProjectlessPaths(), app.getPath('userData')]
    const dirKey = workspacePathKey(dir)
    const realDirKey = workspacePathKey(realDir)
    for (const reserved of reservedRoots) {
      if (!reserved) continue
      const reservedKey = workspacePathKey(reserved)
      let reservedRealKey = reservedKey
      try {
        reservedRealKey = workspacePathKey(await realpath(reserved))
      } catch {
        /* reserved folder may not exist yet */
      }
      if (
        dirKey === reservedKey ||
        dirKey === reservedRealKey ||
        realDirKey === reservedKey ||
        realDirKey === reservedRealKey
      ) {
        throw new Error('This app folder cannot be opened as a project.')
      }
    }
  }

  /**
   * Gate the project folders a settings patch introduces.
   *
   * A save sends the complete list (a reorder, a `lastOpenedAt` bump, a
   * rename), so only a folder no current project already claims is checked:
   * re-checking an existing claim would reject an unrelated save in a profile
   * that already holds a reserved folder — and would make renaming a project
   * impossible. That is also why this lives here and not in the store's merge:
   * the file-load path must keep the projects it finds.
   */
  const assertAddedProjectFolders = async (
    current: readonly Workspace[],
    proposed: readonly Workspace[]
  ): Promise<void> => {
    const claimed = new Set<string>()
    const remember = (workspace: Workspace): void => {
      for (const folder of [workspace.path, ...(workspace.folders ?? [])]) {
        const trimmed = typeof folder === 'string' ? folder.trim() : ''
        if (trimmed) claimed.add(workspacePathKey(trimmed))
      }
    }
    for (const workspace of current) remember(workspace)
    const checked = new Set<string>()
    for (const workspace of proposed) {
      if (!workspace || typeof workspace !== 'object') continue
      for (const folder of [workspace.path, ...(workspace.folders ?? [])]) {
        const trimmed = typeof folder === 'string' ? folder.trim() : ''
        if (!trimmed) continue
        const key = workspacePathKey(trimmed)
        if (claimed.has(key) || checked.has(key)) continue
        checked.add(key)
        await assertProjectRootUnreserved(trimmed)
      }
    }
  }

  // Browser Use: the Plugins page's status, its Connect now button and its
  // Stop. The tool itself never comes through here — it reaches the main
  // process over the loopback bridge, not the renderer bridge.
  ipcMain.handle('browser:status', async (): Promise<BrowserUseStatus> => {
    if (!context.browserUse) return { state: 'stopped', engine: 'auto' }
    return context.browserUse.status()
  })
  ipcMain.handle('browser:launch', async (): Promise<BrowserUseStatus> => {
    if (!context.browserUse) return { state: 'stopped', engine: 'auto' }
    await context.browserUse.ensure().catch(() => undefined)
    return context.browserUse.status()
  })
  ipcMain.handle('browser:stop', async (): Promise<BrowserUseStatus> => {
    if (!context.browserUse) return { state: 'stopped', engine: 'auto' }
    await context.browserUse.stop()
    return context.browserUse.status()
  })

  ipcMain.handle('settings:get', (): AppSettings => settings.get())

  ipcMain.handle('settings:patch', async (_event, patch: Partial<AppSettings>, baseline?: SettingsPatchBaseline): Promise<AppSettings> => {
    // Settings writes take an interprocess lock; waiting for another instance
    // asynchronously keeps the window responsive when one holds it (see
    // `SettingsStore.waitForLock`).
    await waitForSettingsLock()
    // The Project dialog writes its list through this door, not through
    // `workspaces:add`; the reserved-root rule has to run here too, or the
    // dialog registers what the picker refuses. After the lock wait, so the
    // claims it compares against are the ones the patch merges into.
    if (patch && typeof patch === 'object' && Array.isArray(patch.workspaces)) {
      await assertAddedProjectFolders(settings.get().workspaces ?? [], patch.workspaces)
    }
    const next = settings.patch(patch, baseline)
    // The display blocker lives in the main process, so the switch takes
    // effect here rather than waiting for a renderer reload.
    if ('keepAwake' in patch) applyKeepAwake(next.keepAwake === true)
    // A new conversation can start immediately after the preference is saved.
    if ('thinkingLevel' in patch) await settings.waitForPiDefaults()
    if (patch.memoryGeneration === false) context.memory.cancelAutomaticGeneration()
    // The extension reads the switch when its process starts. A conversation
    // that is already running has to be told, or the toggle would wait for
    // the next launch.
    if ('computerUse' in patch) {
      const message = `/desktop-computer ${patch.computerUse ? 'on' : 'off'}`
      for (const key of supervisor.runningKeys()) {
        void supervisor.request(key, 'prompt', { message }, 15_000, { sourceAction: 'computer-use' }).catch(() => {
          /* a process that is exiting can miss the command; the next start reads settings */
        })
      }
    }
    if ('skillContext' in patch) {
      // The prompt section is filtered at each run start, but a live process
      // also has to change its tool loadout: on demand it carries the search
      // tool, and with every skill advertised it does not.
      const message = `/desktop-skills ${patch.skillContext === 'all' ? 'all' : 'on-demand'}`
      for (const key of supervisor.runningKeys()) {
        // Extension commands are handled immediately, even mid-run.
        void supervisor.request(key, 'prompt', { message }, 15_000, { sourceAction: 'skill-context' }).catch(() => {
          /* a process that is exiting can miss the command; the next start reads settings */
        })
      }
    }
    if ('browserUse' in patch) {
      const message = `/desktop-browser ${patch.browserUse ? 'on' : 'off'}`
      for (const key of supervisor.runningKeys()) {
        void supervisor.request(key, 'prompt', { message }, 15_000, { sourceAction: 'browser-use' }).catch(() => {
          /* a process that is exiting can miss the command; the next start reads settings */
        })
      }
      if (!patch.browserUse) {
        void context.browserUse?.stop().catch((error: unknown) => {
          console.error('[pi-desktop] browser stop failed:', error)
        })
      }
    } else if ('browserUseEngine' in patch || 'browserUseVisible' in patch) {
      // The next action re-reads the choice; the running browser was started
      // with the old one, so it is retired rather than kept under a false label.
      void context.browserUse?.stop().catch((error: unknown) => {
        console.error('[pi-desktop] browser stop failed:', error)
      })
    }
    if ('trayPersistent' in patch || 'language' in patch || 'theme' in patch) context.syncTray?.()
    if ('language' in patch) context.syncMenu?.()
    if (patch && typeof patch === 'object') {
      if ('piPath' in patch || 'trustProject' in patch || 'projectTrust' in patch) {
        invalidateSkillCommandsCache()
      }
      if (STANDBY_AFFECTING_SETTINGS.some((key) => key in patch)) {
        // Retire any standby baked with old settings or workspace immediately,
        // and schedule a fresh standby for the new configuration.
        void supervisor.discardStandby?.()
        supervisor.scheduleStandbyReplenish?.()
      }
    }
    // Other saves can finish while this request is waiting for Pi's settings.
    return 'thinkingLevel' in patch ? settings.get() : next
  })

  // Which conversation was open in a project is a convenience hint, not a
  // preference: a switch moves only this field, so it is kept in memory and
  // written behind a short delay instead of paying for a settings write (a lock,
  // a temporary file and a rename — 14 ms median here) on every switch.
  ipcMain.handle('settings:rememberSession', (_event, workspacePath: unknown, file: unknown): AppSettings => {
    if (typeof workspacePath !== 'string' || typeof file !== 'string') return settings.get()
    if (!path.isAbsolute(workspacePath) || !path.isAbsolute(file)) return settings.get()
    if (workspacePath.length > 4_096 || file.length > 4_096) return settings.get()
    return settings.patchLastSession(workspacePath, file)
  })

  ipcMain.handle('remote:status', async () => {
    await context.remoteReady
    return context.remote.status()
  })
  ipcMain.handle('remote:setEnabled', async (_event, enabled: boolean) => {
    await context.remoteReady
    return context.remote.setEnabled(enabled === true)
  })
  ipcMain.handle('remote:configure', async (_event, options: unknown) => {
    await context.remoteReady
    const value = options && typeof options === 'object' && !Array.isArray(options)
      ? options as { port?: unknown; publicUrl?: unknown; tunnel?: unknown }
      : {}
    return context.remote.configure({
      ...(value.port === undefined ? {} : { port: value.port as number }),
      ...(typeof value.publicUrl === 'string' ? { publicUrl: value.publicUrl } : {}),
      ...(typeof value.tunnel === 'boolean' ? { tunnel: value.tunnel } : {})
    })
  })
  ipcMain.handle('remote:newPairing', async () => {
    await context.remoteReady
    return context.remote.newPairing()
  })
  ipcMain.handle('remote:revokeDevice', async (_event, id: string) => {
    await context.remoteReady
    return context.remote.revokeDevice(typeof id === 'string' ? id : '')
  })

  ipcMain.handle('imChannels:status', (): ImChannelStatus[] => context.imChannels?.status() ?? [])
  ipcMain.handle('imChannels:save', (_event, config: ImChannelConfig) => {
    if (!context.imChannels) throw new Error('IM channels are unavailable.')
    return context.imChannels.save(config)
  })
  ipcMain.handle('imChannels:remove', (_event, id: string) => {
    if (!context.imChannels) throw new Error('IM channels are unavailable.')
    return context.imChannels.remove(typeof id === 'string' ? id : '')
  })
  ipcMain.handle('imChannels:test', (_event, id: string) => {
    if (!context.imChannels) throw new Error('IM channels are unavailable.')
    return context.imChannels.test(typeof id === 'string' ? id : '')
  })
  ipcMain.handle('imChannels:wechatLoginCode', (_event, id: string, code: string) => {
    if (!context.imChannels) throw new Error('IM channels are unavailable.')
    return context.imChannels.wechatLoginCode(typeof id === 'string' ? id : '', typeof code === 'string' ? code : '')
  })
  ipcMain.handle('imChannels:wechatLogout', (_event, id: string) => {
    if (!context.imChannels) throw new Error('IM channels are unavailable.')
    return context.imChannels.wechatLogout(typeof id === 'string' ? id : '')
  })
  ipcMain.handle('imChannels:feishuRefreshQr', (_event, id: string) => {
    if (!context.imChannels) throw new Error('IM channels are unavailable.')
    return context.imChannels.feishuRefreshQr(typeof id === 'string' ? id : '')
  })

  ipcMain.handle('memory:get', (): Promise<MemoryState> => context.memory.state())
  ipcMain.handle('memory:remove', (_event, id: string): Promise<MemoryState> => context.memory.remove(id))
  ipcMain.handle('memory:clear', (): Promise<MemoryState> => context.memory.clear())
  ipcMain.handle(
    'memory:generate',
    (_event, options?: MemoryGenerateOptions) => context.memory.generate(options ?? {})
  )
  ipcMain.handle('memory:openFolder', async (): Promise<void> => {
    const error = await shell.openPath(context.memory.root)
    if (error) throw new Error(error)
  })

  /** Every path the storage page measures comes from the main process. */
  const storagePaths = () => ({
    userData: app.getPath('userData'),
    sessionRoots: resolveSessionRoots(settings.get().externalChatFolder),
    logsDir: app.getPath('logs'),
    piCliDir: path.join(app.getPath('userData'), 'pi-cli'),
    updatesDir: path.join(app.getPath('userData'), 'updates')
  })
  const importPaths = (): DataImportPaths => ({
    userData: app.getPath('userData'),
    sessionRoot: resolveSessionRoot(),
    projectlessRoot: path.join(app.getPath('userData'), 'chats')
  })

  ipcMain.handle('storage:report', () => readStorageUsage(storagePaths()))
  ipcMain.handle('storage:cleanup', async (_event, id: unknown) => {
    const cleanup = id as StorageCleanupId
    if (cleanup !== 'indexes' && cleanup !== 'updates' && cleanup !== 'cli' && cleanup !== 'logs') {
      throw new Error('Unknown storage category.')
    }
    // The updater npm-installs the next Pi CLI into its own version folder and
    // only writes `current.json` afterwards; until then that tree is not the
    // active version, and removing it would break the upgrade mid-flight.
    if (cleanup === 'cli' && piCliUpgradeInFlight) {
      throw new Error('A Pi CLI update is running.')
    }
    const result = await cleanupStorage(cleanup, storagePaths())
    // Removing the search sidecars leaves any in-memory answer in place; point
    // the index at its folder again so a build that was writing into it is
    // cancelled and the next search starts from what is left on disk.
    configureSessionSearchIndex(path.join(app.getPath('userData'), 'session-search-index'))
    invalidateSessionCache()
    return result
  })
  ipcMain.handle('storage:reveal', async (_event, target: unknown) => {
    const paths = storagePaths()
    const sources = importPaths()
    const reveal = target as StorageRevealTarget
    let directory: string
    if (reveal === 'userData') directory = paths.userData
    else if (reveal === 'sessions') directory = resolveSessionRoot()
    else if (reveal === 'logs') directory = paths.logsDir
    else if (reveal === 'claude') directory = importSourceRoot('claude-code', sources)
    else if (reveal === 'codex') directory = importSourceRoot('codex', sources)
    else throw new Error('Unknown storage location.')
    const error = await shell.openPath(directory)
    if (error) throw new Error(error)
  })
  ipcMain.handle('storage:scan-sources', () => scanImportSources(importPaths()))
  ipcMain.handle('storage:import', async (event, request: unknown) => {
    if (!request || typeof request !== 'object') throw new Error('The import request is invalid.')
    const value = request as Partial<ImportRequest>
    if (value.source !== 'claude-code' && value.source !== 'codex') {
      throw new Error('Unknown import source.')
    }
    if (
      value.sessionIds !== undefined &&
      (!Array.isArray(value.sessionIds) || value.sessionIds.some((id) => typeof id !== 'string'))
    ) {
      throw new Error('The import request is invalid.')
    }
    const sessionIds = value.sessionIds
    const window = BrowserWindow.fromWebContents(event.sender)
    return runImport({ source: value.source, sessionIds }, importPaths(), (progress) => {
      if (window && !window.isDestroyed()) sendToWindow(window, 'storage:import-progress', progress)
    })
  })

  ipcMain.handle('scheduled-tasks:list', (): ScheduledTask[] => context.scheduledTasks.list())
  ipcMain.handle('scheduled-tasks:create', (_event, input: ScheduledTaskInput) =>
    context.scheduledTasks.create(input)
  )
  ipcMain.handle('scheduled-tasks:update', (_event, id: string, input: ScheduledTaskInput) =>
    context.scheduledTasks.update(id, input)
  )
  ipcMain.handle('scheduled-tasks:setEnabled', (_event, id: string, enabled: boolean) =>
    context.scheduledTasks.setEnabled(id, enabled === true)
  )
  ipcMain.handle('scheduled-tasks:remove', (_event, id: string) => context.scheduledTasks.remove(id))
  ipcMain.handle('scheduled-tasks:runNow', (_event, id: string) => context.scheduledTasks.runNow(id))
  ipcMain.handle('scheduled-tasks:stopRun', (_event, id: string) => context.scheduledTasks.stopRun(id))

  ipcMain.handle('workspaces:pick', async (): Promise<Workspace | null> => {
    try {
      const window = getWindow()
      const result = window && !window.isDestroyed()
        ? await dialog.showOpenDialog(window, {
            title: 'Choose a project folder',
            properties: ['openDirectory', 'createDirectory']
          })
        : await dialog.showOpenDialog({ properties: ['openDirectory'] })
      if (result.canceled || !result.filePaths.length) return null
      const dir = path.resolve(result.filePaths[0])
      // The picker's own dialog is a door to the project list too; the
      // reserved-root rule belongs to the folder about to be registered, not
      // to one handler that happens to register it.
      await assertProjectRootUnreserved(dir)
      await waitForSettingsLock()
      return await serializeWorkspaceMutation(dir, () => {
        const existing = settings.get().workspaces.find(
          (item) => workspacePathKey(item.path) === workspacePathKey(dir)
        )
        if (existing) return existing
        const workspace = createWorkspace(dir)
        const next = settings.addWorkspace(workspace)
        return next.workspaces.find((item) => workspacePathKey(item.path) === workspacePathKey(dir)) ?? workspace
      })
    } catch {
      return null
    }
  })

  ipcMain.handle('workspaces:remove', async (_event, id: unknown, hiddenPath?: unknown): Promise<AppSettings> => {
    const workspaceId = typeof id === 'string' ? id : undefined
    const hidden = typeof hiddenPath === 'string' ? hiddenPath : undefined
    const initialWorkspace = settings.get().workspaces.find(entry => entry.id === workspaceId)
    const targetPath = initialWorkspace?.path ?? hidden
    if (!targetPath) {
      await waitForSettingsLock()
      return settings.removeWorkspace(workspaceId)
    }
    await waitForSettingsLock()
    return serializeWorkspaceMutation(targetPath, () => {
      const workspace = settings.get().workspaces.find(entry => entry.id === workspaceId)
      const next = settings.removeWorkspace(workspaceId, hidden)
      if (!workspace) return next
      // Only stop a project after its removal is saved. stopCwd claims it
      // synchronously, and the settings response can return while it drains.
      const uniqueFolders = new Map<string, string>()
      for (const candidate of [...(workspace.folders ?? [workspace.path]), workspace.path]) {
        const trimmed = candidate?.trim()
        if (!trimmed) continue
        const key = workspacePathKey(trimmed)
        if (!uniqueFolders.has(key)) uniqueFolders.set(key, trimmed)
      }
      for (const folder of uniqueFolders.values()) {
        void stopWorkspaceProcesses(folder).catch((error: unknown) => {
          console.error('[pi-desktop] failed to stop a removed project:', error)
        })
      }
      return next
    })
  })

  // Register a project that the user picked from a conversation. The path is
  // the only thing the renderer knows, so the id and the display name are
  // decided here where the file system is reachable.
  ipcMain.handle(
    'workspaces:add',
    async (_event, rawPath: unknown): Promise<{ workspace: Workspace; settings: AppSettings }> => {
      if (typeof rawPath !== 'string' || !rawPath.trim()) {
        throw new Error('Choose a folder to open as a project.')
      }
      const dir = path.resolve(rawPath.trim())
      // A dropped file is not a project. The renderer cannot stat, so the
      // check lives where the folder is about to be registered.
      let isDirectory = false
      try {
        isDirectory = (await stat(dir)).isDirectory()
      } catch {
        // A path that cannot be stat'd is not a folder either.
      }
      if (!isDirectory) throw new Error('Choose a folder to open as a project.')
      // The same reserved-root rule the Project dialog's door applies through
      // `settings:patch`.
      await assertProjectRootUnreserved(dir)
      await waitForSettingsLock()
      return serializeWorkspaceMutation(dir, () => {
        const current = settings.get()
        const key = workspacePathKey(dir)
        const existing = current.workspaces.find(
          (item) => workspacePathKey(item.path) === key
        )
        if (existing) return { workspace: existing, settings: current }
        const workspace = createWorkspace(dir)
        // The renderer commits the selection only while the switch still owns the view.
        const next = settings.addWorkspace(workspace, false)
        const saved = next.workspaces.find((item) => workspacePathKey(item.path) === key) ?? workspace
        return { workspace: saved, settings: next }
      })
    }
  )

  ipcMain.handle('sessions:list', async (_event, cwd?: unknown, options?: unknown) => {
    // The renderer says which files it knows changed; anything that is not a
    // list of absolute paths is treated as no hint at all (a full walk). When it
    // also says it holds the list (`delta`), the answer is the rows that changed
    // and the files that left — a library of six thousand conversations answers a
    // turn with one row instead of eighteen hundred kilobytes.
    const changed =
      options && typeof options === 'object' && Array.isArray((options as { changed?: unknown }).changed)
        ? ((options as { changed: unknown[] }).changed.filter(
            (file): file is string => typeof file === 'string' && path.isAbsolute(file)
          ))
        : undefined
    const wantsDelta =
      Boolean(changed) && Boolean(options && typeof options === 'object' && (options as { delta?: unknown }).delta === true)
    // The renderer's list is the reader's library, and a session recorded in
    // the OS temp folder belongs to a harness or to Pi's own runtime — its
    // cwd is not a project the reader opened, so it must not grow a project
    // row (or a flat-list conversation) here. Folders the reader registered
    // stay (see `scratchKeepRoots`), and a caller that lists on behalf of an
    // explicit folder (the phone's project pages) does not pass this rule.
    const currentSettings = settings.get()
    const scratch = { hideScratch: true, scratchKeep: scratchKeepRoots(currentSettings) }
    const listed = wantsDelta
      ? await listSessions(
          typeof cwd === 'string' ? cwd : undefined,
          currentSettings.externalChatFolder,
          { changed, delta: true, ...scratch }
        )
      : await listSessions(
          typeof cwd === 'string' ? cwd : undefined,
          currentSettings.externalChatFolder,
          changed ? { changed, ...scratch } : scratch
        )
    // A launch lists everything once; afterwards the newest conversations' search
    // sidecars are warmed in the background, so the first content search finds
    // them rather than building them. A project-scoped listing is not the launch,
    // and the warm itself runs once per process. Once that first page is in, the
    // rest of the library follows in small pages: a search visits the newest
    // conversations first, and the older ones would otherwise build their sidecars
    // inside the reader's first query.
    if (!wantsDelta && (typeof cwd !== 'string' || !cwd)) {
      const warmupTimer = setTimeout(() => {
        const roots = resolveSessionRoots(settings.get().externalChatFolder)
        void warmSessionSearchIndexes(listed as SessionMeta[], roots)
          .then(() => warmRemainingSessionSearchIndexes(listed as SessionMeta[], roots))
          .catch((error: unknown) => {
            console.error('[pi-desktop] session search warmup failed:', error)
          })
      }, 3_000)
      warmupTimer.unref?.()
    }
    if (wantsDelta) {
      // A delta request answers the delta shape only while the kept listing
      // can serve it; a cold or stale snapshot answers every row instead, and
      // the handler must not read `changed` off an array.
      const answer = normalizeSessionListAnswer(listed as SessionMeta[] | SessionListDelta)
      if (Array.isArray(answer)) return answer.map(withoutProjectFolder)
      return {
        changed: answer.changed.map(withoutProjectFolder),
        removed: answer.removed,
        total: answer.total
      }
    }
    return (listed as SessionMeta[]).map(withoutProjectFolder)
  })

  ipcMain.handle('sessions:exportHtml', async (_event, sessionKey: unknown): Promise<SessionExportResult> => {
    if (typeof sessionKey !== 'string' || !sessionKey || !supervisor.has(sessionKey)) {
      throw new Error('Pi is not running for this conversation.')
    }
    const options: Electron.SaveDialogOptions = {
      title: 'Export conversation',
      defaultPath: sessionKey.startsWith('draft:')
        ? 'pi-session.html'
        : `pi-session-${path.basename(sessionKey, '.jsonl')}.html`,
      filters: [{ name: 'HTML', extensions: ['html', 'htm'] }],
      properties: ['showOverwriteConfirmation']
    }
    const window = getWindow()
    const selection = window && !window.isDestroyed()
      ? await dialog.showSaveDialog(window, options)
      : await dialog.showSaveDialog(options)
    if (selection.canceled || !selection.filePath) return { cancelled: true }
    const target = selection.filePath
    if (!/\.html?$/i.test(target)) throw new Error('Choose an HTML file for the export.')
    const targetKey = workspacePathKey(target)
    if (exportingPaths.has(targetKey)) throw new Error('An export to this file is already in progress.')

    // Pi writes directly to its output path. Stage beside the chosen file so
    // only a completed export replaces it, including on a different volume.
    exportingPaths.add(targetKey)
    try {
      const originalVersion = await exportDestinationVersion(target)
      const directory = await mkdtemp(path.join(path.dirname(target), '.pi-export-'))
      const outputPath = path.join(directory, 'session.html')
      try {
        await supervisor.request(sessionKey, 'export_html', { outputPath }, undefined, {
          sourceAction: 'session-export', uiSessionId: sessionKey
        })
        if (!(await lstat(outputPath)).isFile()) throw new Error('Pi did not report an export file')
        if (await exportDestinationVersion(target) !== originalVersion) {
          throw new Error('The export destination changed while Pi was exporting. Choose the destination again.')
        }
        await rename(outputPath, target)
      } finally {
        await unlink(outputPath).catch(() => {})
        await rmdir(directory).catch(() => {})
      }
    } finally {
      exportingPaths.delete(targetKey)
    }
    await rememberExportedDocument(target)
    const openError = await openFile(target).catch(error =>
      error instanceof Error ? error.message : String(error)
    )
    return { cancelled: false, path: target, ...(openError ? { openError } : {}) }
  })

  ipcMain.handle(
    'sessions:exportMarkdown',
    async (_event, sessionKey: unknown, markdown: unknown): Promise<SessionExportResult> => {
      if (typeof sessionKey !== 'string' || !sessionKey) throw new Error('No conversation is open.')
      if (typeof markdown !== 'string' || !markdown.trim()) {
        throw new Error('There is nothing to export yet.')
      }
      if (Buffer.byteLength(markdown, 'utf8') > MAX_SESSION_MARKDOWN_BYTES) {
        throw new Error('The conversation is too large to export as Markdown.')
      }
      const options: Electron.SaveDialogOptions = {
        title: 'Export conversation as Markdown',
        defaultPath: sessionKey.startsWith('draft:')
          ? 'pi-session.md'
          : `pi-session-${path.basename(sessionKey, '.jsonl')}.md`,
        filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }],
        properties: ['showOverwriteConfirmation']
      }
      const window = getWindow()
      const selection = window && !window.isDestroyed()
        ? await dialog.showSaveDialog(window, options)
        : await dialog.showSaveDialog(options)
      if (selection.canceled || !selection.filePath) return { cancelled: true }
      const target = selection.filePath
      if (!/\.(md|markdown)$/i.test(target)) throw new Error('Choose a Markdown file for the export.')
      const targetKey = workspacePathKey(target)
      if (exportingPaths.has(targetKey)) throw new Error('An export to this file is already in progress.')

      // Stage beside the destination so a failed write never leaves half a
      // conversation in the file the reader picked.
      exportingPaths.add(targetKey)
      const directory = path.dirname(target)
      const temporary = path.join(directory, `.${path.basename(target)}.${randomUUID()}.tmp`)
      try {
        const originalVersion = await exportDestinationVersion(target)
        await writeFile(temporary, markdown, { encoding: 'utf8', mode: 0o666 })
        if (await exportDestinationVersion(target) !== originalVersion) {
          throw new Error('The export destination changed while Pi was exporting. Choose the destination again.')
        }
        await rename(temporary, target)
      } finally {
        await unlink(temporary).catch(() => {})
        exportingPaths.delete(targetKey)
      }
      await rememberExportedDocument(target)
      return { cancelled: false, path: target }
    }
  )

  // Each window owns at most one inspector. Never replace a newer read with
  // an older reply, or attach window-specific state to the shared saved cache.
  // Summary-only callers (such as the Context Ring popover) pass
  // `{ retainRecords: false }` so they skip building records and never disturb
  // an open inspector's `snapshotId`.
  type Records = ReturnType<typeof contextMessageRecords>
  const contextReads = new WeakMap<object, string>()
  const inspections = new WeakMap<object, { id: string; records: () => Promise<Records> }>()
  ipcMain.handle(
    'sessions:context',
    async ({ sender }, key: string, options?: SessionContextOptions): Promise<SessionContextSnapshot> => {
      const retain = options?.retainRecords !== false
      const id = retain ? randomUUID() : undefined
      if (id) contextReads.set(sender, id)
      function attach(snapshot: SessionContextSnapshot, records: () => Promise<Records>) {
        if (!id || contextReads.get(sender) !== id) return snapshot
        inspections.set(sender, { id, records })
        return { ...snapshot, snapshotId: id }
      }
      if (typeof key !== 'string' || !key) return contextSnapshot([], 'empty')
      if (supervisor.has(key)) {
        const live = await supervisor.request<{ messages: AgentMessage[] }>(
          key, 'get_messages', {}, 20_000, { sourceAction: 'inspect-context' }
        ).catch(() => undefined)
        if (Array.isArray(live?.messages)) {
          const snapshot = contextSnapshot(live.messages, 'live')
          if (!retain) return snapshot
          const records = contextMessageRecords(snapshot, live.messages)
          return attach(snapshot, async () => records)
        }
        if (supervisor.has(key)) throw new Error('Could not read session context')
      }
      if (key.startsWith('draft:')) return contextSnapshot([], 'empty')
      const opened = await openSessionFile(key, resolveSessionRoots(settings.get().externalChatFolder))
      if (!opened) throw new Error('Could not read session context')
      try {
        const { snapshot, stamp } = await readSavedContextSnapshot(opened.target, opened.handle)
        if (!retain) return snapshot
        // Saved previews are cached without their source messages. Fetch the
        // records on first expansion and refuse a changed file at either end.
        const load = async () => {
          const current = await openSessionFile(key, resolveSessionRoots(settings.get().externalChatFolder))
          if (!current) throw new Error('Session unavailable')
          try {
            if (current.target !== opened.target || await contextFileStamp(current.handle) !== stamp) {
              throw new Error('Session changed')
            }
            const saved = await readSavedContext(current.target, current.handle)
            if (await contextFileStamp(current.handle) !== stamp) throw new Error('Session changed')
            return contextMessageRecords(snapshot, saved.messages)
          } finally {
            await current.handle.close()
          }
        }
        let pending: Promise<Records> | undefined
        return attach(snapshot, () => pending ??= load().catch(error => {
          pending = undefined
          throw error
        }))
      } finally {
        await opened.handle.close()
      }
    }
  )

  ipcMain.handle('sessions:contextMessageJson', async ({ sender }, id: string, index: number) => {
    const inspection = inspections.get(sender)
    if (!inspection || inspection.id !== id || !Number.isSafeInteger(index) || index < 0) {
      throw new Error('Invalid context row')
    }
    const record = (await inspection.records()).get(index)
    if (!record || inspections.get(sender) !== inspection) throw new Error('Message unavailable')
    return JSON.stringify(record, null, 2)
  })

  ipcMain.handle('sessions:releaseContext', ({ sender }, id: string) => {
    if (inspections.get(sender)?.id === id) inspections.delete(sender)
  })

  ipcMain.handle('sessions:hydrate', async (event, file: string, scope?: unknown): Promise<SessionHydrationResult> => {
    const empty = (): SessionHydrationResult => ({ messages: [], historyTruncated: false })
    const sender = (event as { sender?: object } | undefined)?.sender
    // A branch operation reads its transcript independently of navigation.
    // Side chat hydration tracks its own lane so switching Main never cancels Side hydration and vice versa.
    const lane: 'main' | 'side' = scope === 'side' ? 'side' : 'main'
    const token = sender && scope !== 'branch' ? (sessionHydrationSequence += 1) : undefined
    if (sender && token !== undefined) {
      let senderTokens = latestHydrations.get(sender)
      if (!senderTokens) {
        senderTokens = new Map()
        latestHydrations.set(sender, senderTokens)
      }
      senderTokens.set(lane, token)
    }
    const isSuperseded = (): boolean => {
      if (!sender) return false
      const destroyed = (sender as { isDestroyed?: () => boolean }).isDestroyed?.() === true
      return destroyed || (token !== undefined && latestHydrations.get(sender)?.get(lane) !== token)
    }

    const opened = await openSessionFile(file, resolveSessionRoots(settings.get().externalChatFolder))
    if (!opened) return empty()
    if (isSuperseded()) {
      await opened.handle.close().catch(() => {})
      return empty()
    }

    const cacheKey = canonicalSessionFile(opened.target)
    const existing = inflightHydrations.get(cacheKey)
    if (existing && !existing.aborted) {
      existing.supersededChecks.add(isSuperseded)
      await opened.handle.close().catch(() => {})
      const result = await existing.promise
      return isSuperseded() ? empty() : result
    }

    const entry: InflightHydration = {
      supersededChecks: new Set([isSuperseded]),
      aborted: false,
      promise: Promise.resolve(empty())
    }
    entry.promise = (async () => {
      try {
        const result = await readSessionConversation(opened.target, opened.handle, {
          shouldStop: () => {
            if (entry.aborted) return true
            for (const check of entry.supersededChecks) {
              if (!check()) return false
            }
            entry.aborted = true
            if (inflightHydrations.get(cacheKey) === entry) {
              inflightHydrations.delete(cacheKey)
            }
            return true
          }
        })
        // The transcript shows a tool's output only when the reader opens the
        // row, and it is most of the bytes: the bridge carries a preview and the
        // row fetches the rest (`sessions:toolOutput`).
        const hydrated = truncateHydratedToolOutputs(result.messages)
        return {
          messages: hydrated.messages,
          ...(result.originalSession ? { originalSession: true as const } : {}),
          historyTruncated: result.historyTruncated,
          ...(result.taskMode ? { taskMode: result.taskMode } : {}),
          ...(hydrated.truncated.length > 0 ? { toolOutputsTruncated: hydrated.truncated } : {})
        }
      } finally {
        if (inflightHydrations.get(cacheKey) === entry) {
          inflightHydrations.delete(cacheKey)
        }
        await opened.handle.close().catch(() => {})
      }
    })()
    inflightHydrations.set(cacheKey, entry)
    const result = await entry.promise
    return isSuperseded() ? empty() : result
  })

  // Tool rows' full output, for a hydrated conversation whose bridge copy kept
  // previews. A row that opens collects its id here and the batch reads one
  // conversation once: the path is the session file the renderer already holds,
  // and the read re-verifies it inside the store.
  ipcMain.handle('sessions:toolOutputs', async (_event, file: unknown, ids: unknown) => {
    if (typeof file !== 'string' || !Array.isArray(ids)) return {}
    const wanted = ids.filter((id): id is string => typeof id === 'string').slice(0, MAX_TOOL_OUTPUT_BATCH)
    if (wanted.length === 0) return {}
    return await readToolOutputs(
      file,
      wanted,
      resolveSessionRoots(settings.get().externalChatFolder)
    )
  })

  ipcMain.handle('sessions:rename', async (_event, file: string, name: string) => {
    if (typeof name !== 'string') return false
    const opened = await openSessionFile(file, resolveSessionRoots(settings.get().externalChatFolder), true)
    if (!opened) {
      // Allow hot live conversations owned by the supervisor (not yet flushed
      // to disk) to rename over RPC without bypassing FileHandle checks on disk.
      if (typeof file === 'string' && supervisor.hasHotSession?.(file)) {
        return await supervisor.rename(file, name, undefined, false, { hotOnly: true })
      }
      return false
    }
    try {
      return await supervisor.rename(opened.target, name, opened.handle)
    } finally {
      await opened.handle.close().catch(() => {})
    }
  })

  // The sidebar debounces its own input, but a search that already entered
  // the main process keeps reading until it finishes. A newer request marks
  // the earlier one as superseded so the old scan stops at its next file.
  ipcMain.handle('sessions:search', async (event, query: string, limit?: number) => {
    const token = (sessionSearchSequence += 1)
    latestSessionSearches.set(event.sender, token)
    if (typeof query !== 'string' || query.length > MAX_SEARCH_QUERY_LENGTH) return []
    const current = settings.get()
    const archiveFilter = current.sidebarArchiveFilter ?? 'hidden'
    const archived = new Set(current.archivedSessions?.map(archiveSessionKey))
    if (archiveFilter === 'archived' && archived.size === 0) return []
    const hits = await searchSessions(query, limit, {
      sessionRoots: resolveSessionRoots(current.externalChatFolder),
      includeFile: archiveFilter === 'all' || archived.size === 0
        ? undefined
        : (file) => archived.has(archiveSessionKey(file)) === (archiveFilter === 'archived'),
      shouldStop: () => event.sender.isDestroyed?.() === true || latestSessionSearches.get(event.sender) !== token
    })
    // A hit in a scratch conversation names a project the library does not
    // hold — a harness fixture or Pi's own runtime under the OS temp folder.
    // The listing already leaves those out; a search result must not be the
    // one door that still shows them, and a folder the reader registered stays
    // visible the way the listing keeps it.
    const keep = scratchKeepRoots(current)
    return hits
      .filter((hit) => !isScratchSessionCwd(hit.cwd) || keep.some((root) => pathsEqual(root, hit.cwd)))
      .map(withoutProjectFolder)
  })

  ipcMain.handle('sessions:usageStats', async () => {
    const userDir = settings.get().externalChatFolder?.trim()
    return await getAggregatedUsage(userDir || undefined)
  })

  // The renderer's fast journal lives per origin; this answers the union and,
  // on the first dev-server launch after this shipped, also hands over the raw
  // records the built app saved under `file://` so they can be folded with the
  // renderer's own journal and version rules.
  ipcMain.handle(
    'session-timing:read',
    async (_event, timingVersion?: unknown): Promise<SessionTimingReadResult> => {
      await sessionTiming.load()
      sessionTiming.alignTimingVersion(timingVersion)
      let foreignEntries: [string, string][] | undefined
      if (rendererRunsFromDevOrigin() && !sessionTiming.seededFromFileOrigin) {
        const entries = await readFileOriginTimingEntries(SESSION_TIMING_STORAGE_PREFIX)
        if (entries) {
          // An empty origin has nothing to hand over, so it is done; entries
          // that were handed over are marked only once the renderer confirms
          // it folded them (`confirmOriginImport`), because a reply lost to a
          // reload must not consume the one-shot import.
          if (entries.length > 0) foreignEntries = entries
          else sessionTiming.markFileOriginSeeded()
        }
      }
      return { sessions: sessionTiming.snapshot(), ...(foreignEntries ? { foreignEntries } : {}) }
    }
  )
  // Samples arrive in batches; `merge` carries a startup backfill, and the rare
  // migrate/forget operations ride the same door so their order is preserved.
  // The load is awaited so a batch that lands during the first read cannot be
  // replaced by the records that read is about to populate.
  ipcMain.handle('session-timing:apply', async (_event, batch: unknown) => {
    await sessionTiming.load()
    sessionTiming.applyBatch(batch)
  })

  // Git is read from the folder Pi runs in: the review panel and the branch
  // chip describe the work tree the agent is actually editing.
  ipcMain.handle('git:status', (_event, expectedRoot?: unknown, options?: unknown) => {
    // A background refresh says `counts: false` and saves a whole git process;
    // a caller that shows the ± line counts gets them in the same read.
    const counts = !(options && typeof options === 'object' && (options as { counts?: unknown }).counts === false)
    return readStatus(expectedRoot === '' ? '' : gitWorkspaceRoot(context, expectedRoot), { counts })
  })
  // The ± line counts a status read skipped, for the panels that show them.
  ipcMain.handle('git:lineCounts', (_event, expectedRoot?: unknown) =>
    readLineCounts(expectedRoot === '' ? '' : gitWorkspaceRoot(context, expectedRoot))
  )

  ipcMain.handle('git:log', (_event, limit?: number, expectedRoot?: unknown) =>
    readLog(gitWorkspaceRoot(context, expectedRoot), limit)
  )

  ipcMain.handle('git:changeGraph', (_event, limit?: number, expectedRoot?: unknown) =>
    readChangeGraph(gitWorkspaceRoot(context, expectedRoot), limit)
  )

  ipcMain.handle('git:commit', (_event, message: string, includeUnstaged: boolean, expectedRoot: unknown) =>
    gitWrite(context, root => commitWorkingTree(root, message, includeUnstaged === true), expectedRoot)
  )

  ipcMain.handle('git:stageFile', (_event, file: string, expectedRoot: unknown) =>
    gitWrite(context, root => stageFile(root, file), expectedRoot)
  )

  ipcMain.handle('git:unstageFile', (_event, file: string, expectedRoot: unknown) =>
    gitWrite(context, root => unstageFile(root, file), expectedRoot)
  )

  ipcMain.handle('git:stageAll', (_event, expectedRoot: unknown) => gitWrite(context, stageAll, expectedRoot))

  ipcMain.handle('git:unstageAll', (_event, expectedRoot: unknown) => gitWrite(context, unstageAll, expectedRoot))

  ipcMain.handle('git:fileDiff', async (_event, file: string, expectedRoot?: unknown) =>
    readFileDiff(await gitWorktreeRoot(context, expectedRoot), file)
  )

  ipcMain.handle('git:patch', async (_event, file?: string, expectedRoot?: unknown) =>
    readPatch(await gitWorktreeRoot(context, expectedRoot), file)
  )

  ipcMain.handle('git:commitDetail', async (_event, hash: string, expectedRoot?: unknown) => {
    const root =
      expectedRoot !== undefined
        ? await gitWorktreeRoot(context, expectedRoot)
        : (await resolveGitWorktreeRoot(workspaceRoot(context))) ?? workspaceRoot(context)
    return readCommitDetail(root, hash, { includePatch: false })
  })

  ipcMain.handle('git:commitPatch', async (_event, hash: string, expectedRoot?: unknown) => {
    const root =
      expectedRoot !== undefined
        ? await gitWorktreeRoot(context, expectedRoot)
        : (await resolveGitWorktreeRoot(workspaceRoot(context))) ?? workspaceRoot(context)
    return readCommitPatch(root, hash)
  })

  ipcMain.handle('git:commitFileDiff', async (_event, hash: string, file: string, expectedRoot?: unknown) => {
    const root =
      expectedRoot !== undefined
        ? await gitWorktreeRoot(context, expectedRoot)
        : (await resolveGitWorktreeRoot(workspaceRoot(context))) ?? workspaceRoot(context)
    return readCommitFileDiff(root, hash, file)
  })

  ipcMain.handle('git:commitWorktreeDiff', async (_event, hash: string, file: string) =>
    readCommitWorktreeDiff(await gitWorktreeRoot(context), hash, file)
  )

  ipcMain.handle('git:applyPatch', (_event, patch: string, reverse: boolean, expectedRoot: unknown) =>
    gitWrite(context, root => applyPatch(root, patch, reverse === true), expectedRoot)
  )

  ipcMain.handle('git:undoTurn', async (_event, edits: unknown, expectedRoot: unknown, revision?: unknown) => {
    if (typeof expectedRoot !== 'string' || (revision !== undefined &&
        (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)))) {
      return { ok: false, reason: 'unavailable', paths: [] }
    }
    const result = await gitWrite(context, root => undoTurnFiles(root, expectedRoot, edits, revision), expectedRoot)
    if ('revision' in result || 'reason' in result) return result
    return { ok: false, reason: 'unavailable', paths: [], error: result.error }
  })

  ipcMain.handle('git:branches', (_event, expectedRoot?: unknown) =>
    readBranches(gitWorkspaceRoot(context, expectedRoot))
  )

  // The pull request belongs to the branch the open project has checked out, so
  // the probe runs in the same verified folder every other git read uses. The
  // GitHub CLI is not the agent: a machine without it gets a quiet reading.
  ipcMain.handle('git:pullRequest', (_event, expectedRoot?: unknown, branch?: unknown) =>
    readPullRequest(
      gitWorkspaceRoot(context, expectedRoot),
      // GitHub branch names are at most 255 bytes, so this cap only bounds what
      // a renderer may send; it must not shorten a real branch name, because
      // `readPullRequest` compares the value with gh's own `headRefName`.
      typeof branch === 'string' ? branch.slice(0, 1024) : ''
    )
  )

  // The sidebar's read: each row names its conversation's folder, and the
  // folder's own checkout decides which branch is asked about. Every cwd must
  // be one of the folders this app registered, or the read is refused; a
  // projectless chat is skipped rather than probed from a random folder.
  ipcMain.handle('git:sessionPullRequests', (_event, rawCwds: unknown) => {
    const cwds: string[] = []
    for (const entry of Array.isArray(rawCwds) ? rawCwds : []) {
      const root = sessionFolderRoot(context, entry)
      if (!root) continue
      cwds.push(root)
      if (cwds.length >= MAX_SESSION_PR_CWDS) break
    }
    if (cwds.length === 0) return []
    return readSessionPullRequests(cwds)
  })

  // The sidebar's other read: a conversation that opened a pull request in
  // another repository (`cd` into a sibling checkout, or `--repo`) is not
  // answered by its own folder's branch, so the row reads the page the create
  // printed. `gh` resolves a page from any directory; the projectless folder
  // is a stable one that exists, and no workspace path is accepted here.
  ipcMain.handle('git:pullRequestsByUrl', (_event, rawUrls: unknown) => {
    const urls: string[] = []
    for (const entry of Array.isArray(rawUrls) ? rawUrls : []) {
      if (typeof entry !== 'string') continue
      const url = entry.trim()
      if (!/^https?:\/\/[^\s]+$/i.test(url) || url.length > 2048) continue
      urls.push(url)
      if (urls.length >= MAX_SESSION_PR_URLS) break
    }
    if (urls.length === 0) return []
    return readPullRequestsByUrl(urls, projectlessRoot())
  })

  ipcMain.handle('git:switchBranch', (_event, name: string, expectedRoot: unknown) =>
    gitWrite(context, root => switchBranch(root, name), expectedRoot)
  )

  ipcMain.handle('git:createBranch', (_event, name: string, checkout: boolean, expectedRoot: unknown) =>
    gitWrite(context, root => createBranch(root, name, checkout !== false), expectedRoot)
  )

  ipcMain.handle(
    'git:addWorktree',
    (_event, worktreePath: string, branch: string, create: boolean, expectedRoot: unknown) =>
      gitWrite(context, root => addWorktree(root, worktreePath, branch, create !== false), expectedRoot)
  )

  ipcMain.handle('git:removeWorktree', async (_event, worktreePath: unknown, expectedRoot: unknown): Promise<GitRemoveWorktreeResult> => {
    try {
      const workspace = expectedRoot ?? ''
      const root = gitWorkspaceRoot(context, workspace)
      if (typeof worktreePath !== 'string' || !worktreePath) return { ok: false, error: 'No worktree was given.' }
      const target = path.resolve(root, worktreePath)
      return await serializeWorkspaceMutation(target, () => {
        const registration = settings.get().workspaces.find((entry) => pathsEqual(entry.path, target))
        return removeWorktree(root, target, (resolved, remove) => {
          gitWorkspaceRoot(context, workspace)
          const removeIfCurrent = () => {
            gitWorkspaceRoot(context, workspace)
            return terminals.withCwdClosed(resolved, async (): Promise<GitRemoveWorktreeResult> => {
              gitWorkspaceRoot(context, workspace)
              const result = await remove()
              if (!result.ok) return result
              invalidateFileSearchWalk()
              try {
                await waitForSettingsLock()
                return { ...result, settings: settings.removeWorkspace(registration?.id, resolved) }
              } catch (error) {
                console.error('[pi-desktop] could not clear a removed worktree registration:', error)
                return result
              }
            })
          }
          // A parent lock covers a nested worktree. Stop its current process
          // first and keep the folder closed through the Git operation.
          if (isPathWithin(root, resolved)) {
            return supervisor.stopCwd(resolved, () => supervisor.withCwdLock(root, removeIfCurrent))
          }
          return supervisor.withCwdLock(root, () =>
            supervisor.stopCwd(resolved, () => supervisor.withCwdLock(resolved, removeIfCurrent))
          )
        })
      })
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })

  ipcMain.handle('git:revertFile', (_event, file: string, expectedRoot: unknown) =>
    gitWrite(context, root => revertFile(root, file), expectedRoot)
  )

  ipcMain.handle('git:push', (_event, expectedRoot: unknown) => gitWrite(context, pushBranch, expectedRoot))

  ipcMain.handle('git:pull', (_event, expectedRoot: unknown) => gitWrite(context, pullBranch, expectedRoot))

  ipcMain.handle('fs:list', async (_event, dir: string): Promise<FileListResult> => {
    const root = workspaceRoot(context)
    // A relative path is taken from the project root, not from wherever the
    // app happens to be started.
    const location = await resolveWorkspaceLocation(root, dir)
    if (!location) {
      // A folder the gate refuses (a link leaving the project) is not an
      // empty folder: the tree shows the refusal instead, because "empty"
      // would be a false answer about a directory that has contents.
      if (await isRefusedExistingFolder(root, dir)) {
        throw new Error('This folder is outside the project.')
      }
      return { entries: [], truncated: false }
    }
    const { target } = location
    const candidates: Dirent[] = []
    let scannedEntries = 0
    let truncated = false
    try {
      const directory = await opendir(target)
      for await (const entry of directory) {
        if (scannedEntries >= MAX_DIRECTORY_SCAN_ENTRIES) {
          truncated = true
          break
        }
        scannedEntries += 1
        if (entry.isDirectory() && TREE_SKIP_DIRS.has(entry.name)) continue
        candidates.push(entry)
      }
    } catch {
      truncated = true
    }

    const current = await resolveWorkspaceLocation(root, dir)
    if (!current || current.root !== location.root || current.target !== target) {
      return { entries: [], truncated: true }
    }
    candidates.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    if (candidates.length > MAX_DIRECTORY_LIST_ENTRIES) truncated = true
    const listed = await mapWithConcurrency(
      candidates.slice(0, MAX_DIRECTORY_LIST_ENTRIES),
      SEARCH_STAT_CONCURRENCY,
      async (entry): Promise<FileEntry> => {
        const full = path.join(target, entry.name)
        let kind: FileEntry['kind'] = entry.isDirectory() ? 'directory' : 'file'
        let size: number | undefined
        if (entry.isFile()) {
          try {
            const info = await lstat(full)
            if (info.isFile()) size = info.size
          } catch {
            size = undefined
          }
        } else if (entry.isSymbolicLink()) {
          // A link is not a file until its target says so. A junction to a
          // folder is a folder in the tree — clicking it expands instead of
          // handing a directory to the preview as a file that cannot be read —
          // a link to a file takes that file's size, and a broken link (or a
          // target a passive listing must not follow) stays a file row whose
          // read says what it is. See `linkedTargetKind` for the guard.
          const linked = await linkedTargetKind(full, location.root)
          if (linked) {
            kind = linked.kind
            size = linked.size
          }
        }
        return {
          name: entry.name,
          path: full,
          kind,
          size
        }
      }
    )
    // The resolved kind decides where a link row lands: a folder among folders.
    listed.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    return { entries: listed, truncated }
  })

  ipcMain.handle('fs:read', (_event, file: string): Promise<FileReadResult> =>
    readFileForViewerResult(context, file)
  )
  // A produced file's size for its card: the same doors as the read, without
  // the bytes.
  ipcMain.handle('fs:fileSize', (_event, file: string): Promise<number | null> =>
    fileSizeForViewer(context, file)
  )

  /**
   * The file viewer's own door to the system: open the file it is showing.
   *
   * The path is judged by the viewer's read gate — the same workspace and
   * external doors, the same credential-store refusals — not merely by
   * containment, so a renderer path that names an arbitrary file is answered
   * exactly as the read would answer it. The configured default opener decides
   * where it lands; the system fallback keeps `openFile`'s allow-list, because
   * an OS association can execute what it is given.
   */
  ipcMain.handle('fs:openWithDefaultApp', async (_event, file: unknown): Promise<string> => {
    if (typeof file !== 'string' || !file) return 'Invalid path.'
    const result = await readFileForViewerResult(context, file)
    if (!result.ok) {
      switch (result.reason) {
        case 'missing':
          return 'This file no longer exists.'
        case 'folder':
          return 'This is a folder, not a file.'
        case 'blocked':
          return 'This file cannot be opened here.'
        default:
          return 'That file could not be read.'
      }
    }
    const failure = await openFile(result.file.path)
    // Source files are not handed to the OS association (it would run what it
    // is given); an editor can still open them, so the refusal names that door.
    return failure === OPEN_FILE_NEEDS_EDITOR
      ? 'This file type opens in an editor. Choose one in Settings.'
      : failure
  })

  ipcMain.handle('fs:search', async (
    event,
    query: string,
    limit?: number,
    scope?: FileSearchScope
  ): Promise<FileSearchResult> => {
    // A component only supersedes its own walks; the composer and file tree can
    // search at the same time in the same renderer window.
    const searchScope =
      scope === 'composer-mention' || scope === 'side-composer-mention' || scope === 'file-tree'
        ? scope
        : 'default'
    const token = (fileSearchSequence += 1)
    let senderSearches = latestFileSearches.get(event.sender)
    if (!senderSearches) {
      senderSearches = new Map()
      latestFileSearches.set(event.sender, senderSearches)
    }
    senderSearches.set(searchScope, token)
    const superseded = () =>
      event.sender.isDestroyed?.() === true || senderSearches.get(searchScope) !== token
    if (typeof query === 'string' && query.length > MAX_SEARCH_QUERY_LENGTH) {
      return { entries: [], truncated: false }
    }
    const root = workspaceRoot(context)
    if (!root) return { entries: [], truncated: false }
    // The walk itself lives in `file-search.ts`: an empty query keeps the tree it
    // read, so the letters typed after `@` are answered in memory instead of
    // walking the project again (see that file).
    return searchWorkspaceFiles(root, typeof query === 'string' ? query : '', {
      limit,
      superseded
    })
  })

  // Search what is inside the files, not only their names. The walk is the
  // same one the file search uses, so both see the same project.
  ipcMain.handle('fs:searchText', async (event, query: string, limit?: number): Promise<TextSearchResult> => {
    // Clearing the query or leaving the workspace must invalidate any walk
    // that was already reading files.
    const token = (textSearchSequence += 1)
    latestTextSearches.set(event.sender, token)
    if (typeof query !== 'string' || query.length > MAX_SEARCH_QUERY_LENGTH) {
      return { hits: [], truncated: false }
    }
    const superseded = () =>
      event.sender.isDestroyed?.() === true || latestTextSearches.get(event.sender) !== token
    const root = workspaceRoot(context)
    const needle = query.trim().toLowerCase()
    if (!root || !needle) return { hits: [], truncated: false }
    const requestedLimit = Number.isFinite(limit) ? Math.trunc(limit as number) : MAX_SEARCH_RESULTS
    const ceiling = Math.min(Math.max(requestedLimit, 1), MAX_SEARCH_RESULTS)
    const base = path.resolve(root)
    const [realRoot, deniedChecker] = await Promise.all([
      realpath(root).catch(() => undefined),
      createDeniedExternalChecker(appSecretFiles())
    ])
    const hits: TextSearchHit[] = []
    let scannedBytes = 0
    let truncated = false
    let stopWalk = false
    let pendingFiles: string[] = []
    // Typing another character should not leave the previous query reading the
    // project; the sidebar's versioning only ignores the answer, not the work.

    const flushPending = async (): Promise<void> => {
      if (pendingFiles.length === 0 || stopWalk || superseded()) {
        pendingFiles = []
        return
      }
      const batch = pendingFiles
      pendingFiles = []
      for (let offset = 0; offset < batch.length;) {
        if (superseded() || stopWalk) return
        const remainingHits = ceiling - hits.length
        const remainingBytes = MAX_TEXT_SEARCH_SCAN_BYTES - scannedBytes
        // Reserve the worst case for each reader. Only the last reader can
        // receive less than a full file's allowance, and then it runs alone.
        const width = Math.max(1, Math.min(
          Math.floor(remainingHits / MAX_TEXT_HITS_PER_FILE),
          Math.floor(remainingBytes / MAX_FILE_BYTES),
          batch.length - offset
        ))
        const results = await Promise.all(
          batch.slice(offset, offset + width).map(file =>
            searchFileText(root, file, needle, remainingHits, remainingBytes, realRoot, superseded, deniedChecker)
          )
        )
        offset += width
        for (const result of results) {
          if (result.budgetExceeded) {
            truncated = true
            stopWalk = true
            return
          }
          if (result.incomplete) truncated = true
          scannedBytes += result.bytesRead
          if (result.hits.length) hits.push(...result.hits)
          if (hits.length >= ceiling) {
            truncated = true
            stopWalk = true
            return
          }
        }
      }
    }

    // Several directory iterators can call onFile concurrently. They must
    // finish charging one batch before the next reserves the same budget.
    let activeBatch: Promise<void> | undefined
    const queueFile = (file: string): boolean | Promise<boolean> => {
      if (stopWalk || superseded()) return false
      if (activeBatch) return activeBatch.then(() => queueFile(file))
      pendingFiles.push(file)
      if (pendingFiles.length < TEXT_SEARCH_CONCURRENCY) return true
      activeBatch = flushPending().finally(() => { activeBatch = undefined })
      return activeBatch.then(() => !stopWalk && !superseded())
    }

    // The directories are read by the shared walk (`file-search.ts`), from the list
    // the `@` menu just walked when one is young: a text search then pays for the
    // files' contents, not for walking the project again. Every file is still
    // opened through the verified gate by `searchFileText`.
    const walked = await walkProjectFiles(
      base,
      file => queueFile(file.full),
      {
        maxEntries: MAX_TEXT_SEARCH_SCAN_ENTRIES,
        superseded,
        preferKept: true,
        keep: true
      }
    )
    await flushPending()
    if (superseded()) return { hits: [], truncated: false }
    if (walked.truncated) truncated = true
    hits.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line)
    return { hits: hits.slice(0, ceiling), truncated }
  })

  ipcMain.handle('fs:listImages', async (event): Promise<ImageListResult> => {
    const token = (imageListSequence += 1)
    latestImageLists.set(event.sender, token)
    const shouldStop = () =>
      event.sender.isDestroyed() || latestImageLists.get(event.sender) !== token
    const root = workspaceRoot(context)
    return await listProjectImages(root, MAX_IMAGE_RESULTS, shouldStop)
  })

  ipcMain.handle('sessions:remove', async (_event, file: string): Promise<boolean> => {
    try {
      const sessionRoots = resolveSessionRoots(settings.get().externalChatFolder)
      const verifiedParent = await resolveSessionFilePath(file, sessionRoots)
      const removed = await removeSessionFile(file, supervisor, sessionRoots)
      if (removed && verifiedParent && context.sideChatBindings) {
        const boundSide = context.sideChatBindings.takeSideFilesForParent(verifiedParent)
        if (boundSide.runtimeKeys.length) {
          await Promise.all(boundSide.runtimeKeys.map((key) => supervisor.stop(key).catch(() => {})))
        }
        if (boundSide.sideFiles.length) {
          await Promise.all(
            boundSide.sideFiles.map((sideFile) =>
              removeSessionFile(sideFile, supervisor, sessionRoots).catch(() => false)
            )
          )
        }
      }
      return removed
    } catch (error) {
      console.error('[pi-desktop] could not delete the session file:', error)
      return false
    }
  })

  ipcMain.handle('fs:reveal', async (_event, file: string) => {
    let target = await resolveWorkspacePath(workspaceRoot(context), file)
    if (!target && typeof file === 'string' && path.isAbsolute(file)) {
      for (const folder of registeredWorkspaceFolders(context)) {
        target = await resolveWorkspacePath(folder, file)
        if (target) break
      }
    }
    if (target) shell.showItemInFolder(target)
  })

  ipcMain.handle('image:generate', async (_event, request: ImageGenerationRequest) => {
    // The composer names the prompt and the picture's shape, not where it
    // lands: the folder is the app-wide setting, resolved per project, and a
    // request may still override it (an older client, a test).
    const outputDir = request?.outputDir || normaliseImageOutputDir(context.settings.get().imageOutputDir)
    const generated = await generateImages({ ...request, outputDir }, workspaceRoot(context))
    if (generated.length > 0) invalidateFileSearchWalk()
    return generated
  })

  /**
   * A picture pasted into the composer, written next to the conversation.
   *
   * It lands in the folder Pi runs in — the project, or the chats folder for a
   * projectless conversation — because that is the only place the `@` list
   * searches and a path relative to the working directory can be read back
   * from. Unlike `fs:saveImage`, which asks the user where an exported picture
   * should go, this one never opens a dialog: a failure is `null`, and the
   * composer falls back to attaching the picture only.
   */
  ipcMain.handle(
    'fs:savePastedImage',
    async (_event, data: string, mimeType: string, cwd: unknown): Promise<{ path: string; root: string } | null> => {
      if (typeof cwd !== 'string') return null
      const extension = typeof mimeType === 'string' ? pastedImageExtension(mimeType) : null
      const buffer = decodeImageData(data)
      if (!extension || !buffer) return null
      const resolved = await resolveRuntimeCwd(context, cwd)
      if (!resolved || !runtimeCwdStillRegistered(context, resolved)) return null
      const root = resolved.cwd
      const stamp = Date.now()
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const name = attempt
          ? `pi-picture-${stamp}-${attempt}.${extension}`
          : `pi-picture-${stamp}.${extension}`
        const target = path.join(root, name)
        try {
          // `wx` fails on a name that already exists rather than overwriting a
          // file of the project, and a read-only folder answers EROFS or EACCES.
          await writeFile(target, buffer, { flag: 'wx' })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
          const code = (error as NodeJS.ErrnoException).code
          if (code !== 'ENOENT' && code !== 'ENOTDIR') {
            console.error('[pi-desktop] could not save the pasted picture:', error)
          }
          return null
        }
        invalidateFileSearchWalk()
        return { path: target, root }
      }
      return null
    }
  )

  // A picture the model produced. It arrives as base64, so it is written
  // from here rather than fetched from somewhere.
  ipcMain.handle(
    'fs:saveImage',
    async (_event, data: string, mimeType: string): Promise<string | null> => {
      if (typeof mimeType !== 'string' || !mimeType.toLowerCase().startsWith('image/')) return null
      const buffer = decodeImageData(data)
      if (!buffer) return null
      const extension = mimeType.includes('png')
        ? 'png'
        : mimeType.includes('webp')
          ? 'webp'
          : mimeType.includes('gif')
            ? 'gif'
            : 'jpg'
      let result: Electron.SaveDialogReturnValue
      try {
        const window = getWindow()
        result = window && !window.isDestroyed()
          ? await dialog.showSaveDialog(window, {
              title: 'Save the picture',
              defaultPath: `pi-picture-${Date.now()}.${extension}`,
              filters: [{ name: 'Image', extensions: [extension] }]
            })
          : await dialog.showSaveDialog({
              defaultPath: `pi-picture-${Date.now()}.${extension}`
            })
      } catch {
        return null
      }
      if (result.canceled || !result.filePath) return null
      try {
        await writeFile(result.filePath, buffer)
        return result.filePath
      } catch (error) {
        console.error('[pi-desktop] could not save the picture:', error)
        return null
      }
    }
  )

  const resolveValidatedParentKey = async (
    rawParentKey: unknown,
    cwd: string,
    sessionRoots: readonly string[]
  ): Promise<string | null> => {
    if (typeof rawParentKey !== 'string' || !rawParentKey.trim() || isSideSessionKey(rawParentKey)) {
      return null
    }
    if (rawParentKey.startsWith('draft:')) return rawParentKey
    const verified = await resolveSessionFilePath(rawParentKey, sessionRoots)
    if (verified) return verified
    // Allow an active live parent session whose JSONL has not flushed its first byte yet.
    const liveInfo = supervisor.has(rawParentKey) ? supervisor.sessionInfo?.(rawParentKey) : undefined
    if (liveInfo && liveInfo.role !== 'side' && (await runtimeCwdsMatch(liveInfo.cwd, cwd))) {
      return rawParentKey
    }
    return null
  }

  ipcMain.handle(
    'sideChat:resolve',
    async (_event, parentSessionKey: unknown, rawCwd: unknown): Promise<SideChatStateSnapshot> => {
      const resolvedCwd = await resolveRuntimeCwd(context, rawCwd)
      if (!resolvedCwd) throw new Error('Working folder is not an available workspace.')
      const sessionRoots = resolveSessionRoots(context.settings.get().externalChatFolder)
      const parentKey = await resolveValidatedParentKey(parentSessionKey, resolvedCwd.cwd, sessionRoots)
      if (!parentKey) throw new Error("Conversation file is not in Pi's session store.")
      const resolved = context.sideChatBindings
        ? await context.sideChatBindings.resolve(parentKey, resolvedCwd.cwd, sessionRoots)
        : { parentSessionKey: parentKey, activeSideKey: mintSideDraftKey(), hasPersistedHistory: false }
      const meta = context.mainMirror
        ? await context.mainMirror.getSnapshotMeta(parentKey, sessionRoots)
        : { parentRunning: Boolean(supervisor.sessionInfo(parentKey)?.running), parentTurnCount: 0, sessionChangedFiles: [] }
      return {
        parentSessionKey: resolved.parentSessionKey,
        activeSideKey: resolved.activeSideKey,
        hasPersistedHistory: resolved.hasPersistedHistory,
        parentRunning: meta.parentRunning,
        parentTurnCount: meta.parentTurnCount,
        sessionChangedFiles: meta.sessionChangedFiles
      }
    }
  )

  ipcMain.handle('sideChat:stagePrompt', async (_event, input: unknown): Promise<void> => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return
    const payload = input as SideChatStagePromptInput
    if (typeof payload.sideSessionKey !== 'string' || !payload.sideSessionKey) return
    if (typeof payload.parentSessionKey !== 'string' || !payload.parentSessionKey) return
    if (isSideSessionKey(payload.parentSessionKey)) return
    context.sideChatBridge?.stagePrompt(payload)
  })

  ipcMain.handle(
    'sideChat:clear',
    async (_event, parentSessionKey: unknown, rawCwd: unknown): Promise<SideChatStateSnapshot> => {
      const resolvedCwd = await resolveRuntimeCwd(context, rawCwd)
      if (!resolvedCwd) throw new Error('Working folder is not an available workspace.')
      const sessionRoots = resolveSessionRoots(context.settings.get().externalChatFolder)
      const parentKey = await resolveValidatedParentKey(parentSessionKey, resolvedCwd.cwd, sessionRoots)
      if (!parentKey) throw new Error("Conversation file is not in Pi's session store.")
      const cleared = context.sideChatBindings
        ? await context.sideChatBindings.clear(
            parentKey,
            resolvedCwd.cwd,
            (file, roots) => removeSessionFile(file, supervisor, roots),
            sessionRoots
          )
        : { parentSessionKey: parentKey, activeSideKey: mintSideDraftKey(), hasPersistedHistory: false }
      const meta = context.mainMirror
        ? await context.mainMirror.getSnapshotMeta(parentKey, sessionRoots)
        : { parentRunning: Boolean(supervisor.sessionInfo(parentKey)?.running), parentTurnCount: 0, sessionChangedFiles: [] }
      return {
        parentSessionKey: cleared.parentSessionKey,
        activeSideKey: cleared.activeSideKey,
        hasPersistedHistory: cleared.hasPersistedHistory,
        parentRunning: meta.parentRunning,
        parentTurnCount: meta.parentTurnCount,
        sessionChangedFiles: meta.sessionChangedFiles
      }
    }
  )

  ipcMain.handle('sideChat:stopForParent', async (_event, parentSessionKey: unknown): Promise<void> => {
    if (typeof parentSessionKey !== 'string' || !parentSessionKey.trim()) return
    if (context.sideChatBindings) {
      await context.sideChatBindings.stopForParent(parentSessionKey)
    } else {
      await supervisor.stopSideForParent(parentSessionKey)
    }
  })

  ipcMain.handle('runtime:start', async (_event, options: RuntimeStartOptions) => {
    if (!options || typeof options !== 'object') return { ok: false, error: 'Invalid runtime options.' }
    const resolvedCwd = await resolveRuntimeCwd(context, options.cwd)
    if (!resolvedCwd) return { ok: false, error: 'Working folder is not an available workspace.' }
    const cwd = resolvedCwd.cwd
    const sessionRoots = resolveSessionRoots(context.settings.get().externalChatFolder)
    const validated = await validateRuntimeSessionFile(options.sessionFile, cwd, sessionRoots)
    if (!validated.ok) {
      return { ok: false, error: runtimeSessionFileError(validated.reason) }
    }
    const role: SessionRuntimeRole =
      options.role === 'side' || isSideSessionKey(validated.sessionFile) ? 'side' : 'main'
    let parentSessionKey: string | undefined
    if (role === 'side' && options.parentSessionKey !== undefined) {
      const validParent = await resolveValidatedParentKey(options.parentSessionKey, cwd, sessionRoots)
      if (!validParent) return { ok: false, error: "Parent conversation file is not in Pi's session store." }
      parentSessionKey = validParent
    }
    if (!runtimeCwdStillRegistered(context, resolvedCwd)) {
      return { ok: false, error: 'Working folder is no longer an available workspace.' }
    }
    const sessionKey = validated.sessionFile || (role === 'side' ? mintSideDraftKey() : `draft:${randomUUID()}`)
    if (role === 'side' && parentSessionKey) {
      context.sideChatBindings?.noteSideAssociation(sessionKey, parentSessionKey, cwd)
    }
    return supervisor.ensure({
      ...options,
      role,
      ...(parentSessionKey ? { parentSessionKey } : {}),
      sessionFile: validated.sessionFile,
      sessionKey,
      cwd,
      customInstructions: runtimeInstructions(context, cwd)
    })
  })

  ipcMain.handle('runtime:prompt-prewarmed', (_event, key: unknown, cwd: unknown, message: unknown, kind: unknown) => {
    if (typeof key !== 'string' || isSideSessionKey(key) ||
        (!key.startsWith('draft:') && (!path.isAbsolute(key) || !key.endsWith('.jsonl'))) ||
        (kind !== 'steer' && kind !== 'followUp') ||
        typeof cwd !== 'string' || typeof message !== 'string' || !message.trim() || /^[!/]/.test(message.trimStart())) {
      throw new Error('Invalid conversation prompt')
    }
    return supervisor.promptPrewarmed(key, message, kind, async () => {
      const resolved = await resolveRuntimeCwd(context, cwd)
      if (!resolved || !runtimeCwdStillRegistered(context, resolved)) {
        throw new Error('Working folder is not an available workspace.')
      }
      return resolved.cwd
    })
  })

  ipcMain.handle('runtime:ensure', async (_event, options: RuntimeEnsureOptions) => {
    if (!options || typeof options !== 'object') return { ok: false, error: 'Invalid runtime options.' }
    // A standby claim settles in memory: the preverified hint and the spawn-time
    // fingerprint compare against the snapshot this process last saw, so the
    // hot path reads the in-process copy instead of stat-ing the settings file
    // for every conversation. Any path that goes on to touch the disk re-reads
    // a fresh snapshot below.
    const initialSettings = readCachedSettings(context.settings)
    const preverified = matchPreverifiedStandbyCwd(context, options.cwd, initialSettings)
    let didAsyncWork = false
    const resolvedCwd =
      preverified ?? (didAsyncWork = true, await resolveRuntimeCwd(context, options.cwd))
    if (!resolvedCwd) return { ok: false, error: 'Working folder is not an available workspace.' }
    const cwd = resolvedCwd.cwd
    if (typeof options.sessionKey !== 'string' || !options.sessionKey) {
      return { ok: false, error: 'Missing conversation id' }
    }
    const role: SessionRuntimeRole =
      options.role === 'side' || isSideSessionKey(options.sessionKey) || isSideSessionKey(options.sessionFile)
        ? 'side'
        : 'main'
    const currentSettings = didAsyncWork ? context.settings.get() : initialSettings
    const sessionRoots =
      options.sessionFile !== undefined || (role === 'side' && options.parentSessionKey !== undefined)
        ? resolveSessionRoots(currentSettings.externalChatFolder)
        : undefined
    let parentSessionKey: string | undefined
    if (role === 'side' && options.parentSessionKey !== undefined) {
      didAsyncWork = true
      const validParent = await resolveValidatedParentKey(options.parentSessionKey, cwd, sessionRoots!)
      if (!validParent) return { ok: false, error: "Parent conversation file is not in Pi's session store." }
      parentSessionKey = validParent
    }
    if (
      (options.sessionFile === undefined ||
        (typeof options.sessionFile === 'string' && options.sessionFile.length > 0)) &&
      supervisor.isReadyMatch?.({
        sessionKey: options.sessionKey,
        cwd,
        sessionFile: options.sessionFile,
        role
      })
    ) {
      if (didAsyncWork && !runtimeCwdStillRegistered(context, resolvedCwd)) {
        return { ok: false, error: 'Working folder is no longer an available workspace.' }
      }
      if (role === 'side' && parentSessionKey) {
        context.sideChatBindings?.noteSideAssociation(options.sessionKey, parentSessionKey, cwd)
      }
      return supervisor.ensure({
        ...options,
        role,
        ...(parentSessionKey ? { parentSessionKey } : {}),
        cwd
      })
    }
    const validated =
      options.sessionFile === undefined
        ? ({ ok: true, sessionFile: undefined } as const)
        : ((didAsyncWork = true), await validateRuntimeSessionFile(options.sessionFile, cwd, sessionRoots!))
    // Pi can report a newly assigned session path before it has flushed the
    // JSONL. A hot runtime already owns that key, so reuse it without treating
    // the not-yet-written path as a request to open a session file.
    const runtimeIsLive =
      typeof options.sessionKey === 'string' &&
      typeof supervisor.has === 'function' &&
      supervisor.has(options.sessionKey)
    const liveInfo = runtimeIsLive ? supervisor.sessionInfo?.(options.sessionKey) : undefined
    if (runtimeIsLive) {
      if (!liveInfo?.cwd) return { ok: false, error: runtimeSessionFileError('metadata') }
      didAsyncWork = true
      if (!(await runtimeCwdsMatch(liveInfo.cwd, cwd))) {
        return { ok: false, error: runtimeSessionFileError('cwd') }
      }
    }
    const isPendingLiveFile =
      !validated.ok &&
      validated.reason === 'unavailable' &&
      runtimeIsLive &&
      typeof options.sessionFile === 'string' &&
      canonicalSessionFile(options.sessionFile) === canonicalSessionFile(options.sessionKey) &&
      liveInfo !== undefined
    if (!validated.ok && !isPendingLiveFile) {
      return { ok: false, error: runtimeSessionFileError(validated.reason) }
    }
    const latestSettings = didAsyncWork ? context.settings.get() : initialSettings
    if (didAsyncWork && !runtimeCwdStillRegistered(context, resolvedCwd, latestSettings)) {
      return { ok: false, error: 'Working folder is no longer an available workspace.' }
    }
    if (role === 'side' && parentSessionKey) {
      context.sideChatBindings?.noteSideAssociation(options.sessionKey, parentSessionKey, cwd)
    }
    const configFingerprint = standbyConfigFingerprint(latestSettings, cwd)
    const skillScope = {
      trustProject: effectiveTrust(latestSettings, cwd),
      piPath: latestSettings.piPath?.trim() ?? ''
    }
    return supervisor.ensure(
      {
        ...options,
        role,
        ...(parentSessionKey ? { parentSessionKey } : {}),
        sessionFile: validated.ok ? validated.sessionFile : undefined,
        cwd,
        customInstructions: runtimeInstructions(context, cwd, latestSettings)
      },
      undefined,
      configFingerprint,
      skillScope
    )
  })

  // The composer's ghost text. The renderer names the conversation it just saw
  // settle; the guess reads that session through the same verified handle every
  // other session read uses, and a failure answers `null` rather than UI.
  ipcMain.handle('predictions:suggest', async (_event, file: unknown): Promise<string | null> => {
    const current = settings.get()
    if (current.promptPrediction !== true) return null
    if (typeof file !== 'string' || !file.trim()) return null
    return suggestNextPrompt({
      file,
      settings: current,
      sessionRoots: resolveSessionRoots(current.externalChatFolder)
    })
  })

  ipcMain.handle('runtime:has', (_event, sessionKey: string) => {
    return typeof sessionKey === 'string' && supervisor.has(sessionKey)
  })

  ipcMain.handle('runtime:skill-commands', () => {
    const current = settings.get()
    const root = workspaceRoot(context) || projectlessRoot()
    const trustProject = effectiveTrust(current, root)
    const piPath = current.piPath?.trim() ?? ''
    return discoverSkillCommands(root, current.piPath, trustProject, {
      queryLiveCommands: () =>
        supervisor.queryReadyRuntimeCommands?.(root, { trustProject, piPath }) ?? Promise.resolve(undefined)
    })
  })

  ipcMain.handle('runtime:stop', async (_event, sessionKey: unknown) => {
    if (typeof sessionKey !== 'string' || !sessionKey.trim()) return
    await supervisor.stop(sessionKey)
  })

  ipcMain.handle('runtime:stopCwd', async (_event, cwd: unknown) => {
    const target = await resolveRuntimeStopCwd(context, cwd)
    if (target) await stopWorkspaceProcesses(target)
  })

  const ALLOWED_RUNTIME_COMMANDS = new Set([
    'prompt',
    'steer',
    'follow_up',
    'abort',
    'clear_queue',
    'new_session',
    'get_state',
    'set_model',
    'cycle_model',
    'get_available_models',
    'set_thinking_level',
    'cycle_thinking_level',
    'get_available_thinking_levels',
    'set_steering_mode',
    'set_follow_up_mode',
    'compact',
    'set_auto_compaction',
    'set_auto_retry',
    'abort_retry',
    'bash',
    'abort_bash',
    'get_session_stats',
    'fork',
    'clone',
    'get_fork_messages',
    'get_entries',
    'get_tree',
    'get_last_assistant_text',
    'set_session_name',
    'get_messages',
    'get_commands'
  ])

  ipcMain.handle(
    'runtime:request',
    async (
      _event,
      command: unknown,
      payload: unknown = {},
      timeoutMs?: number,
      trace?: unknown,
      sessionKey?: string
    ) => {
      if (typeof command !== 'string' || !command.trim()) {
        throw new Error('Invalid runtime command')
      }
      if (command === 'switch_session') {
        throw new Error('Session switching must go through runtime:start/ensure')
      }
      if (command === 'export_html') {
        throw new Error('Conversation export must go through sessions:exportHtml')
      }
      if (!ALLOWED_RUNTIME_COMMANDS.has(command)) {
        throw new Error(`Unsupported runtime command: ${command}`)
      }
      const safePayload: Record<string, unknown> =
        payload && typeof payload === 'object' && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)
          : {}
      const hint = readTraceHint(trace)
      const key = typeof sessionKey === 'string' && sessionKey ? sessionKey : hint?.uiSessionId
      if (!key) throw new Error('Missing conversation id')
      if (command === 'bash' && typeof safePayload.id === 'string' && safePayload.id.startsWith('inline-bash-')) {
        const id = safePayload.id
        try {
          return await supervisor.request(key, command, safePayload, timeoutMs, hint)
        } finally {
          context.flushInlineCommand?.(id)
        }
      }
      const result = await supervisor.request(key, command, safePayload, timeoutMs, hint)
      if (command === 'get_commands') {
        const commands = (result as { commands?: PiCommand[] } | undefined)?.commands
        if (Array.isArray(commands)) {
          const info = supervisor.sessionInfo?.(key)
          if (info?.cwd && info.role === 'main') {
            const current = settings.get()
            const currentTrust = effectiveTrust(current, info.cwd)
            const currentPiPath = current.piPath?.trim() ?? ''
            if (info.trustProject === currentTrust && (info.piPath ?? '') === currentPiPath) {
              seedSkillCommandsCache(info.cwd, current.piPath, currentTrust, commands)
            }
          }
        }
      }
      return result
    }
  )

  ipcMain.handle(
    'runtime:respondUi',
    async (_event, id: string, response: ExtensionUiResponse, sessionKey?: string) => {
      const key = typeof sessionKey === 'string' && sessionKey ? sessionKey : ''
      supervisor.respondUi(key, id, response)
    }
  )

  ipcMain.handle('auth:check', async (_event, provider?: string) => {
    return checkAuth(provider, settings.get().piPath)
  })

  // Configuration only: this never connects to a server, it reads the two
  // mcp.json files the Pi process would load.
  ipcMain.handle('mcp:read', () => {
    const current = settings.get()
    const root = workspaceRoot(context)
    return readMcpConfig(root, effectiveTrust(current, root))
  })
  ipcMain.handle('mcp:setEnabled', (_event, name: string, enabled: boolean) => {
    const current = settings.get()
    const root = workspaceRoot(context)
    return setMcpServerEnabled(name, enabled, root, effectiveTrust(current, root))
  })
  ipcMain.handle('hooks:read', () => readHooksFile(hooksFilePath()))
  ipcMain.handle('hooks:save', async (_event, input: unknown) => {
    const hooks = await writeHooksFile(hooksFilePath(), input)
    return { hooks }
  })
  ipcMain.handle('mcp:remove', (_event, name: string) => {
    const current = settings.get()
    const root = workspaceRoot(context)
    return removeMcpServer(name, root, effectiveTrust(current, root))
  })
  // The status door is the one that connects: a one-shot `pi mcp list`. It
  // sets up its own connections, so it never touches a conversation's process.
  ipcMain.handle('mcp:checkStatus', () => {
    const current = settings.get()
    const root = workspaceRoot(context)
    const trusted = effectiveTrust(current, root)
    // `pi mcp list` has no `--approve`; it reads project config only when Pi's
    // own trust store trusts the folder. When this app does not trust the
    // project, run from the projectless folder so a status check can never
    // start a command from a `.pi/mcp.json` the reader refused.
    const cwd = trusted ? root : projectlessRoot()
    const config = readMcpConfig(cwd, trusted)
    const slowestSeconds = config.servers
      .filter((server) => server.enabled)
      .reduce(
        (longest, server) =>
          Math.max(
            longest,
            typeof server.timeout === 'number' && server.timeout > 0 ? server.timeout : 60
          ),
        60
      )
    return checkMcpStatus({
      cwd,
      customPiPath: current.piPath,
      // The handshake and `tools/list` each get the server's timeout.
      timeoutMs: Math.min(Math.max(slowestSeconds * 2_000 + 30_000, 180_000), 600_000)
    })
  })

  // The marketplace snapshot is bundled; refresh and install are the only
  // paths that touch the network or the Pi CLI.
  ipcMain.handle('marketplace:list', () => listMarketplace())
  ipcMain.handle('marketplace:piCatalog', async (_event, query: PiCatalogQuery | undefined) => {
    if (query !== undefined && (typeof query !== 'object' || query === null)) {
      throw new Error('Invalid package catalog query.')
    }
    const value = query ?? {}
    try {
      return await fetchNpmCatalog(value)
    } catch (error) {
      // The npm index is the catalog now. pi.dev's server-rendered first page
      // is the fallback for a cold start with the index unreachable; its
      // dynamic routes (search, paging) are challenged, so only the landing
      // page of a kind can be served from it.
      const page = Math.max(1, Math.floor(value.page ?? 1))
      if (!(value.query ?? '').trim() && page === 1) return fetchPiCatalog(value)
      throw error
    }
  })
  // The packages this build ships in `plugins/`: they are not on npm, so the
  // catalog cannot list them. The page merges them into its plugin tab.
  ipcMain.handle('marketplace:localPackages', () => localMarketplaceEntries())
  // A shipped package's folder is a directory, and `shell:openPath` may only
  // hand the OS the documents the app wrote. The id is resolved through the
  // same scans that drew the card or the managed row, so the renderer never
  // names a path.
  ipcMain.handle('marketplace:openPackageFolder', (_event, id: unknown) => {
    const current = settings.get()
    const root = workspaceRoot(context)
    return openMarketplaceFolder(typeof id === 'string' ? id : '', {
      cwd: root,
      trustProject: effectiveTrust(current, root)
    })
  })
  // The finish step a shipped package declares. The id is resolved through the
  // same scan that produced its card, so a renderer cannot name a command.
  ipcMain.handle('marketplace:setupStatus', (_event, id: unknown) => {
    if (typeof id !== 'string' || !id.trim()) throw new Error('Invalid package id.')
    return marketplaceSetupStatus(id)
  })
  ipcMain.handle('marketplace:runSetup', (_event, id: unknown, input: unknown) => {
    if (typeof id !== 'string' || !id.trim()) throw new Error('Invalid package id.')
    const value = typeof input === 'object' && input !== null ? (input as { apiKey?: unknown }) : {}
    return runMarketplaceSetup(
      id,
      { apiKey: typeof value.apiKey === 'string' ? value.apiKey : undefined },
      { customPiPath: settings.get().piPath }
    )
  })
  // The details sheet asks for one package at a time; the name is validated in
  // the main process before it becomes part of a registry URL.
  ipcMain.handle('marketplace:piPackageDetails', (_event, name: unknown) => {
    if (typeof name !== 'string' || !name.trim()) return null
    return fetchNpmPackageDetails(name)
  })
  ipcMain.handle('marketplace:refresh', () => refreshMarketplace())
  ipcMain.handle('marketplace:installed', () => {
    const current = settings.get()
    const root = workspaceRoot(context)
    return listInstalledMarketplaceIds({
      cwd: root,
      trustProject: effectiveTrust(current, root)
    })
  })
  ipcMain.handle('marketplace:managed', () => {
    const current = settings.get()
    const root = workspaceRoot(context)
    return listManagedPackages({
      cwd: root,
      trustProject: effectiveTrust(current, root)
    })
  })
  ipcMain.handle('marketplace:install', async (event, id: unknown, runId: unknown) => {
    if (typeof id !== 'string' || !id.trim()) {
      return { ok: false, output: 'Invalid marketplace entry id.' }
    }
    try {
      return await installMarketplaceEntry(id, {
        cwd: workspaceRoot(context),
        customPiPath: settings.get().piPath,
        onProgress: installProgressReporter(BrowserWindow.fromWebContents(event.sender), runId)
      })
    } finally {
      invalidateSkillCommandsCache()
    }
  })
  ipcMain.handle('marketplace:installNpm', async (event, packageName: unknown, runId: unknown) => {
    if (typeof packageName !== 'string' || !packageName.trim()) {
      return { ok: false, output: 'Invalid npm package name.' }
    }
    try {
      return await installNpmPackage(packageName, {
        cwd: workspaceRoot(context),
        customPiPath: settings.get().piPath,
        onProgress: installProgressReporter(BrowserWindow.fromWebContents(event.sender), runId)
      })
    } finally {
      invalidateSkillCommandsCache()
    }
  })
  ipcMain.handle('marketplace:installGitRepository', async (event, repository: unknown, runId: unknown) => {
    if (typeof repository !== 'string' || !repository.trim()) {
      return { ok: false, output: 'Invalid GitHub repository.' }
    }
    try {
      return await installGitRepository(repository, {
        cwd: workspaceRoot(context),
        customPiPath: settings.get().piPath,
        onProgress: installProgressReporter(BrowserWindow.fromWebContents(event.sender), runId)
      })
    } finally {
      invalidateSkillCommandsCache()
    }
  })
  ipcMain.handle('marketplace:createResource', async (_event, input: unknown) => {
    if (!input || typeof input !== 'object') {
      return { ok: false, output: 'Invalid resource input.' }
    }
    try {
      return await createResource(input as Parameters<typeof createResource>[0])
    } finally {
      invalidateSkillCommandsCache()
    }
  })
  ipcMain.handle('marketplace:setPackageEnabled', async (_event, id: unknown, enabled: unknown) => {
    if (typeof id !== 'string' || !id.trim() || typeof enabled !== 'boolean') {
      return { ok: false, output: 'Invalid package action.' }
    }
    const current = settings.get()
    const root = workspaceRoot(context)
    try {
      return await setPackageEnabled(id, enabled, root, effectiveTrust(current, root))
    } finally {
      invalidateSkillCommandsCache()
    }
  })
  ipcMain.handle('marketplace:removePackage', async (_event, id: unknown) => {
    if (typeof id !== 'string' || !id.trim()) {
      return { ok: false, output: 'Invalid package id.' }
    }
    const current = settings.get()
    const root = workspaceRoot(context)
    try {
      return await removePackage(id, root, effectiveTrust(current, root))
    } finally {
      invalidateSkillCommandsCache()
    }
  })

  ipcMain.handle('shell:nativeIcons', () => nativeAppIcons())

  ipcMain.handle('shell:openPath', async (_event, target: unknown): Promise<string> => {
    if (typeof target !== 'string' || !target) return 'Invalid path.'
    let workspaceResolved = await resolveWorkspacePath(workspaceRoot(context), target)
    if (!workspaceResolved && path.isAbsolute(target)) {
      for (const workspace of context.settings.get().workspaces ?? []) {
        const candidates = workspace.folders?.length
          ? [workspace.path, ...workspace.folders]
          : [workspace.path]
        for (const folder of candidates) {
          if (!folder) continue
          workspaceResolved = await resolveWorkspacePath(folder, target)
          if (workspaceResolved) break
        }
        if (workspaceResolved) break
      }
    }
    if (workspaceResolved) {
      const ext = path.extname(workspaceResolved).toLowerCase()
      if (OPEN_PATH_IMAGE_EXTENSIONS.has(ext)) {
        return shell.openPath(workspaceResolved)
      }
      if (OPEN_PATH_DOCUMENT_EXTENSIONS.has(ext)) {
        return openFile(workspaceResolved)
      }
      return 'Only an exported document can be opened from here.'
    }
    const exportedResolved = await resolveExportedDocumentPath(target)
    if (!exportedResolved) return 'Path is not available inside the open project.'
    if (!OPEN_PATH_DOCUMENT_EXTENSIONS.has(path.extname(exportedResolved).toLowerCase())) {
      return 'Only an exported document can be opened from here.'
    }
    return openFile(exportedResolved)
  })

  ipcMain.handle('shell:openInExplorer', async (_event, target: unknown) => {
    if (typeof target !== 'string' || !target) return 'Invalid path.'
    for (const workspace of settings.get().workspaces) {
      const candidates = workspace.folders?.length
        ? [workspace.path, ...workspace.folders]
        : [workspace.path]
      for (const folder of candidates) {
        if (typeof folder !== 'string' || !folder.trim()) continue
        const location = await resolveWorkspaceLocation(folder, target)
        if (location && location.target === location.root) return await shell.openPath(location.target)
      }
    }
    return 'Path is not a registered project folder.'
  })

  ipcMain.handle('shell:openExternal', async (_event, url: string) => {
    if (!/^https?:\/\//i.test(url)) return
    await shell.openExternal(url)
  })

  // A picture from the project, read as a data URL. The inspector's viewer
  // draws the project's images, and it may not touch the disk itself.
  ipcMain.handle(
    'fs:readImageDataUrl',
    (_event, file: string, maxBytes?: number) => readImageDataUrl(context, file, maxBytes)
  )
}

/**
 * Persist an app-release update snapshot while carrying over a stored `piCli`
 * reading only when the existing snapshot belonged to the same running app
 * version (`existing.app.current === status.current`).
 */
export function persistAppReleaseUpdateState(
  userDataDir: string,
  status: VersionItemStatus,
  piCli?: VersionItemStatus
): void {
  const existing = readUpdateState(userDataDir)
  const carriedCli = existing?.app?.current === status.current ? existing.piCli : undefined
  const storedCli = piCli && !piCli.error ? piCli : carriedCli
  writeUpdateState(userDataDir, {
    app: status,
    ...(storedCli ? { piCli: storedCli } : {}),
    checkedAt: Date.now()
  })
}

/**
 * Refresh the `piCli` half of a stored update snapshot when one exists for the
 * running app version, so a fresh CLI check or completed CLI upgrade never
 * leaves an obsolete CLI update notice behind on disk.
 */
export function persistPiCliUpdateState(
  userDataDir: string,
  runningAppVersion: string,
  piCli: VersionItemStatus
): void {
  if (piCli.error) return
  const existing = readUpdateStateForVersion(userDataDir, runningAppVersion)
  if (!existing?.app) return
  writeUpdateState(userDataDir, {
    ...existing,
    piCli,
    checkedAt: Date.now()
  })
}

/**
 * Send to the renderer, tolerating a window that is already gone.
 *
 * Pi keeps producing output for a moment after it is asked to stop, and that
 * can land after the window was closed. Calling `webContents.send` on a
 * destroyed window throws "Object has been destroyed" and takes the whole
 * main process down with an error dialog.
 */
export function sendToWindow(window: BrowserWindow | null, channel: string, payload: unknown): void {
  if (!window || window.isDestroyed()) return
  const contents = window.webContents
  if (!contents || contents.isDestroyed()) return
  try {
    contents.send(channel, payload)
  } catch (error) {
    console.error(`[pi-desktop] could not deliver "${channel}":`, error)
  }
}

/** Longest progress line the dialog can show without wrapping into the buttons. */
const INSTALL_PROGRESS_CHARS = 180
/** How often one install may push a line to the renderer. */
const INSTALL_PROGRESS_INTERVAL_MS = 100

/**
 * Relay one install's CLI output to the window that started it.
 *
 * `pi install` prints its own progress and can run for a minute, so the dialog
 * shows the newest line — without it the wait was a bare spinner that read as a
 * frozen window. A stdout chunk is not a line, and a package manager can print
 * thousands of them, so the reporter keeps the tail after the last newline and
 * flushes at most ten times a second. The tail survives between chunks, so a
 * line split across two reads is still delivered whole.
 */
function installProgressReporter(
  window: BrowserWindow | null,
  runId: unknown
): (chunk: string) => void {
  // A renderer that sends no id gets no events: an install with no dialog
  // listening would otherwise push lines nobody asked for.
  if (typeof runId !== 'string' || !runId) return () => {}
  let buffer = ''
  let timer: ReturnType<typeof setTimeout> | null = null
  const flush = (): void => {
    timer = null
    const newline = buffer.lastIndexOf('\n')
    // A chunk is not a line: npm prints "Installing X...\n" in one write and
    // then goes quiet for half a minute. Take the last *complete* line, and
    // keep the unterminated tail so a line split across two reads still arrives
    // whole. Without the split, a chunk that ends with "\n" looked like an
    // empty line and every message was dropped.
    let candidate: string
    if (newline >= 0) {
      const complete = buffer.slice(0, newline)
      const lineStart = complete.lastIndexOf('\n') + 1
      candidate = complete.slice(lineStart)
      buffer = buffer.slice(newline + 1)
    } else {
      candidate = buffer
    }
    const line = candidate.replace(/\s+/g, ' ').trim().slice(0, INSTALL_PROGRESS_CHARS)
    if (!line) return
    sendToWindow(window, 'marketplace:installProgress', { runId, line })
  }
  return (chunk: string): void => {
    // Only the newest line matters; a long buffered run must not grow forever.
    buffer = `${buffer}${chunk}`.slice(-4000)
    if (timer) return
    timer = setTimeout(flush, INSTALL_PROGRESS_INTERVAL_MS)
  }
}

interface CoalescedEventEntry {
  ownerId: string
  event: PiEvent
}

/** Defensively clone stream events to prevent shared-object mutation */
function cloneStreamEvent(event: PiEvent): PiEvent {
  if (
    event.type === 'message_update' &&
    event.assistantMessageEvent &&
    typeof event.assistantMessageEvent === 'object'
  ) {
    return {
      ...event,
      assistantMessageEvent: { ...(event.assistantMessageEvent as Record<string, unknown>) }
    }
  }
  return { ...event }
}

function isCoalescableStreamEvent(event: PiEvent): boolean {
  if (event.type === 'bash_execution_update') {
    return typeof event.id === 'string' && event.id.startsWith('inline-bash-') && typeof event.delta === 'string'
  }
  if (event.type === 'message_delta' || event.type === 'tool_execution_update') {
    return true
  }
  if (event.type === 'message_update') {
    const sub = (event as { assistantMessageEvent?: { type?: string } }).assistantMessageEvent?.type
    if (sub === 'text_delta' || sub === 'thinking_delta' || sub === 'toolcall_delta') {
      return true
    }
  }
  return false
}

function tryCoalesceEvent(entry: CoalescedEventEntry, next: PiEvent): boolean {
  const last = entry.event
  if (last.type === 'bash_execution_update' && next.type === last.type && last.id === next.id &&
      typeof last.delta === 'string' && typeof next.delta === 'string') {
    last.delta += next.delta
    return true
  }
  if (last.type === 'message_delta' && next.type === 'message_delta') {
    if (typeof last.delta === 'string' && typeof next.delta === 'string') {
      ;(last as Record<string, unknown>).delta = last.delta + next.delta
      return true
    }
    return false
  }
  if (last.type === 'message_update' && next.type === 'message_update') {
    const lastSub = last.assistantMessageEvent as Record<string, unknown> | undefined
    const nextSub = next.assistantMessageEvent as Record<string, unknown> | undefined
    if (
      lastSub &&
      nextSub &&
      lastSub.type === nextSub.type &&
      lastSub.contentIndex === nextSub.contentIndex &&
      (lastSub.type === 'text_delta' || lastSub.type === 'thinking_delta' || lastSub.type === 'toolcall_delta') &&
      typeof lastSub.delta === 'string' &&
      typeof nextSub.delta === 'string'
    ) {
      const delta = lastSub.delta + nextSub.delta
      if (lastSub.type === 'thinking_delta') {
        // The newest snapshot can mark the block as redacted.
        entry.event = { ...next, assistantMessageEvent: { ...nextSub, delta } }
      } else {
        lastSub.delta = delta
      }
      return true
    }
  }
  return false
}

const DELTA_BATCH_MS = 8
const MAX_PENDING_PER_OWNER = 64
const STDERR_BATCH_MS = 16
const MAX_STDERR_BATCH_LINES = 64

/** Forward runtime traffic to the renderer window. */
export function bridgeRuntime(context: IpcContext): void {
  const { supervisor, settings, getWindow } = context
  const pendingByOwner = new Map<string, CoalescedEventEntry[]>()
  const pendingStderrByOwner = new Map<string, string[]>()
  const hookedWindows = new WeakSet<BrowserWindow>()
  let deltaTimer: ReturnType<typeof setTimeout> | null = null
  let stderrTimer: ReturnType<typeof setTimeout> | null = null

  const clearPendingAll = (): void => {
    if (deltaTimer) {
      clearTimeout(deltaTimer)
      deltaTimer = null
    }
    if (stderrTimer) {
      clearTimeout(stderrTimer)
      stderrTimer = null
    }
    pendingByOwner.clear()
    pendingStderrByOwner.clear()
  }

  const activeWindow = (): BrowserWindow | null => {
    const window = getWindow()
    if (!window || window.isDestroyed()) {
      clearPendingAll()
      return null
    }
    if (!hookedWindows.has(window)) {
      hookedWindows.add(window)
      window.on?.('closed', clearPendingAll)
    }
    return window
  }

  const sendOwnerBatch = (window: BrowserWindow, batch: CoalescedEventEntry[]): void => {
    if (batch.length === 0) return
    const payload: RuntimeEvent | RuntimeEvent[] = batch.length === 1 ? batch[0] : batch
    sendToWindow(window, 'runtime:event', payload)
  }

  const flushOwner = (ownerId: string): void => {
    const batch = pendingByOwner.get(ownerId)
    if (!batch || batch.length === 0) return
    pendingByOwner.delete(ownerId)
    if (pendingByOwner.size === 0 && deltaTimer) {
      clearTimeout(deltaTimer)
      deltaTimer = null
    }
    const window = activeWindow()
    if (!window) return
    sendOwnerBatch(window, batch)
  }

  context.flushInlineCommand = (id) => {
    // A draft can become a saved session during the command. Its owner key
    // changes, but its RPC id travels with the command through the rename.
    for (const [owner, batch] of pendingByOwner) {
      if (batch.some(({ event }) => event.type === 'bash_execution_update' && event.id === id)) {
        flushOwner(owner)
      }
    }
  }

  const flushAllOwners = (): void => {
    if (deltaTimer) {
      clearTimeout(deltaTimer)
      deltaTimer = null
    }
    if (pendingByOwner.size === 0) return
    const entries = Array.from(pendingByOwner.entries())
    pendingByOwner.clear()
    const window = activeWindow()
    if (!window) return
    for (const [, batch] of entries) {
      sendOwnerBatch(window, batch)
    }
  }

  const flushStderrOwner = (ownerId: string): void => {
    const lines = pendingStderrByOwner.get(ownerId)
    if (!lines || lines.length === 0) return
    pendingStderrByOwner.delete(ownerId)
    if (pendingStderrByOwner.size === 0 && stderrTimer) {
      clearTimeout(stderrTimer)
      stderrTimer = null
    }
    const window = activeWindow()
    if (!window) return
    sendToWindow(window, 'runtime:stderr', { ownerId, line: lines.join('\n') })
  }

  const flushAllStderr = (): void => {
    if (stderrTimer) {
      clearTimeout(stderrTimer)
      stderrTimer = null
    }
    if (pendingStderrByOwner.size === 0) return
    const entries = Array.from(pendingStderrByOwner.entries())
    pendingStderrByOwner.clear()
    const window = activeWindow()
    if (!window) return
    for (const [ownerId, lines] of entries) {
      if (lines.length > 0) {
        sendToWindow(window, 'runtime:stderr', { ownerId, line: lines.join('\n') })
      }
    }
  }

  const scheduleDeltaFlush = (): void => {
    if (deltaTimer) return
    deltaTimer = setTimeout(flushAllOwners, DELTA_BATCH_MS)
    deltaTimer.unref?.()
  }

  const scheduleStderrFlush = (): void => {
    if (stderrTimer) return
    stderrTimer = setTimeout(flushAllStderr, STDERR_BATCH_MS)
    stderrTimer.unref?.()
  }

  const queueEvent = (payload: { ownerId: string; event: PiEvent }): void => {
    if (!activeWindow()) return
    let ownerQueue = pendingByOwner.get(payload.ownerId)
    if (!ownerQueue) {
      ownerQueue = []
      pendingByOwner.set(payload.ownerId, ownerQueue)
    }

    // If tool_execution_update, replace any earlier pending update for the same (ownerId, toolCallId)
    if (payload.event.type === 'tool_execution_update' && payload.event.toolCallId) {
      for (let i = ownerQueue.length - 1; i >= 0; i--) {
        const item = ownerQueue[i]
        if (
          item.event.type === 'tool_execution_update' &&
          item.event.toolCallId === payload.event.toolCallId
        ) {
          item.event = cloneStreamEvent(payload.event)
          scheduleDeltaFlush()
          return
        }
      }
    }

    const last = ownerQueue[ownerQueue.length - 1]
    if (last && tryCoalesceEvent(last, payload.event)) {
      if (last.event.type === 'bash_execution_update' && typeof last.event.delta === 'string' &&
          last.event.delta.length >= 256 * 1024) flushOwner(payload.ownerId)
      return
    }

    if (ownerQueue.length >= MAX_PENDING_PER_OWNER) {
      flushOwner(payload.ownerId)
      ownerQueue = []
      pendingByOwner.set(payload.ownerId, ownerQueue)
    }

    ownerQueue.push({ ownerId: payload.ownerId, event: cloneStreamEvent(payload.event) })
    scheduleDeltaFlush()
  }

  const queueStderr = (payload: { ownerId: string; line: string }): void => {
    if (!activeWindow()) return
    let lines = pendingStderrByOwner.get(payload.ownerId)
    if (!lines) {
      lines = []
      pendingStderrByOwner.set(payload.ownerId, lines)
    }
    lines.push(payload.line)
    if (lines.length >= MAX_STDERR_BATCH_LINES) {
      flushStderrOwner(payload.ownerId)
      return
    }
    scheduleStderrFlush()
  }

  activeWindow()

  // Pi may retry after agent_end. Keep a preview per owner and publish it at settle.
  const runCompletions = new Map<string, ReturnType<typeof describeRunCompletion>>()
  /**
   * A long command earns its own notice.
   *
   * The run's settle already has a toast; a shell command that ran for ten
   * seconds is the other thing a reader who left the window wants to hear about,
   * and it ends while the run is still going. The command's own name travels
   * from `tool_execution_start`, because `tool_execution_end` carries no args.
   */
  const activeRuns = new Set<string>()
  const runningShellCommands = new Map<
    string,
    { sessionKey: string; command: string; toolCallId: string }
  >()
  const shellCommandKey = (sessionKey: string, toolCallId: string) =>
    `${sessionKey}\u0000${toolCallId}`

  /**
   * The conversation a desktop notification is about.
   *
   * A toast that only says "finished" is indistinguishable from the next one
   * when several runs overlap; the name is what tells the reader which window
   * to come back to. The name is read through the same metadata cache the
   * sidebar uses, so a settle costs one incremental read at most.
   */
  const describeNotificationSession = async (ownerId: string): Promise<string> => {
    if (!ownerId || ownerId.startsWith('draft:')) return ''
    try {
      const meta = await getSessionMeta(ownerId, resolveSessionRoots(readCachedSettings(settings).externalChatFolder))
      const name = (meta?.name || meta?.preview || '').replace(/\s+/g, ' ').trim()
      return name.length > 60 ? `${name.slice(0, 59)}…` : name
    } catch {
      return ''
    }
  }

  // One immediate delivery per text block. The rest of a fast provider's
  // output still shares the regular batch timer with the other sessions.
  const awaitingText = new Set<string>()
  // One bounded log for the answers that took minutes. Recording is the whole
  // contract: the run is left alone, because stopping it would throw away the
  // work it already did.
  const stallLogFile = path.join(app.getPath('userData'), 'model-stalls.jsonl')
  supervisor.on('event', (payload: { ownerId: string; event: PiEvent }) => {
    const event = payload.event
    if (event.type === 'message_end') {
      const stall = modelStallRecord(payload.ownerId, (event as { message?: AgentMessage }).message)
      if (stall) recordModelStall(stall, stallLogFile)
    }
    if (event.type === 'message_update') {
      const part = event.assistantMessageEvent as { type?: string; delta?: unknown } | undefined
      if (part?.type === 'text_start') awaitingText.add(payload.ownerId)
      if (part?.type === 'text_end' || part?.type === 'done') awaitingText.delete(payload.ownerId)
      if (part?.type === 'text_delta' && typeof part.delta === 'string' && part.delta.length &&
          awaitingText.delete(payload.ownerId)) {
        flushOwner(payload.ownerId)
        sendToWindow(activeWindow(), 'runtime:event', payload)
        return
      }
    } else if (event.type === 'message_end' || event.type === 'agent_settled') {
      awaitingText.delete(payload.ownerId)
    }
    if (isCoalescableStreamEvent(event)) {
      queueEvent(payload)
      return
    }

    // Structural/phase event or extension dialog approval:
    // Flush only this owner's pending coalesced deltas first so intra-session order is strictly maintained
    flushOwner(payload.ownerId)

    const window = activeWindow()
    sendToWindow(window, 'runtime:event', payload)

    const sessionKey = payload.ownerId
    if (isSideSessionKey(sessionKey) || supervisor.sessionInfo?.(sessionKey)?.role === 'side') {
      return
    }
    if (event.type === 'agent_start') {
      runCompletions.delete(sessionKey)
      activeRuns.add(sessionKey)
    }
    if (event.type === 'agent_end') runCompletions.set(sessionKey, describeRunCompletion(event.messages))
    if (
      event.type === 'tool_execution_start' &&
      (event.toolName === 'bash' || event.toolName === 'powershell')
    ) {
      const start = event as { toolCallId?: unknown; args?: { command?: unknown } }
      const toolCallId = typeof start.toolCallId === 'string' ? start.toolCallId : ''
      const command = start.args?.command
      if (toolCallId && typeof command === 'string' && command.trim()) {
        runningShellCommands.set(shellCommandKey(sessionKey, toolCallId), {
          sessionKey,
          command,
          toolCallId
        })
      }
    }
    if (event.type === 'tool_execution_end') {
      const end = event as {
        toolCallId?: unknown
        toolName?: unknown
        isError?: unknown
        durationMs?: unknown
      }
      const toolCallId = typeof end.toolCallId === 'string' ? end.toolCallId : ''
      const toolName = typeof end.toolName === 'string' ? end.toolName : ''
      const shellKey = shellCommandKey(sessionKey, toolCallId)
      const started = runningShellCommands.get(shellKey)
      runningShellCommands.delete(shellKey)
      const shellDuration = end.durationMs
      const shellPreferences = readCachedSettings(settings)
      const shellWindow = activeWindow()
      const windowFocused = Boolean(
        shellWindow && !shellWindow.isDestroyed() && shellWindow.isFocused()
      )
      if (
        started &&
        shouldNotifyShellEnd({
          toolName,
          durationMs: typeof shellDuration === 'number' ? shellDuration : undefined,
          runActive: activeRuns.has(sessionKey),
          notificationsEnabled: shellPreferences.desktopNotifications !== false,
          windowFocused
        })
      ) {
        const chinese = shellPreferences.language === 'zh-CN'
        const { heading, body } = shellEndNotice(started.command, end.isError === true, chinese)
        void describeNotificationSession(sessionKey).then((name) => {
          const currentWindow = activeWindow()
          if (
            readCachedSettings(settings).desktopNotifications === false ||
            (currentWindow && !currentWindow.isDestroyed() && currentWindow.isFocused())
          ) {
            return
          }
          if (!context.revealWindow && (!currentWindow || currentWindow.isDestroyed())) return
          showDesktopNotification(currentWindow, {
            title: name || heading,
            body,
            revealWindow: context.revealWindow,
            onActivate: () => {
              if (context.deliverToWindow) {
                context.deliverToWindow('notification:open', { sessionKey }, { reveal: true })
              } else {
                sendToWindow(activeWindow(), 'notification:open', { sessionKey })
              }
            }
          })
        }).catch((error: unknown) => {
          console.error('[pi-desktop] notification failed:', error)
        })
      }
    }
    if (event.type === 'agent_settled') {
      activeRuns.delete(sessionKey)
      for (const [key, value] of runningShellCommands) {
        if (value.sessionKey === sessionKey) runningShellCommands.delete(key)
      }
    }

    const settled = event.type === 'agent_settled'
    const completion = settled ? runCompletions.get(sessionKey) : undefined
    if (settled) runCompletions.delete(sessionKey)
    const needsInput = event.type === 'extension_ui_request' &&
      ['select', 'confirm', 'input', 'editor'].includes(String(event.method ?? ''))
    if (!settled && !needsInput) return

    const preferences = readCachedSettings(settings)
    const canNotify = Boolean(context.revealWindow || (window && !window.isDestroyed()))
    if (!canNotify || (window && !window.isDestroyed() && window.isFocused()) || preferences.desktopNotifications === false) return

    const chinese = preferences.language === 'zh-CN'
    let heading: string
    let body: string
    if (settled) {
      if (event.aborted || event.runtimeStopped) return
      const failed = event.crashed || completion?.failed
      heading = failed ? (chinese ? '任务失败' : 'Run failed') : (chinese ? '任务已完成' : 'Run finished')
      body = event.crashed
        ? (chinese ? 'Pi 在任务完成前退出' : 'Pi stopped before the run finished')
        : completion?.body || heading
    } else {
      const ask = String(event.title ?? event.message ?? '').trim()
      const needsInputLabel = chinese ? '需要你的输入' : 'Needs your input'
      heading = ask || needsInputLabel
      body = ask
        ? (chinese ? `需要你的输入：${ask}` : `Needs your input: ${ask}`)
        : needsInputLabel
    }

    void describeNotificationSession(sessionKey).then((name) => {
      const currentWindow = activeWindow()
      if (
        (currentWindow && !currentWindow.isDestroyed() && currentWindow.isFocused()) ||
        readCachedSettings(settings).desktopNotifications === false
      ) return
      if (!context.revealWindow && (!currentWindow || currentWindow.isDestroyed())) return
      showDesktopNotification(currentWindow, {
        title: name || heading,
        body,
        revealWindow: context.revealWindow,
        onActivate: () => {
          if (context.deliverToWindow) {
            context.deliverToWindow('notification:open', { sessionKey }, { reveal: true })
          } else {
            sendToWindow(activeWindow(), 'notification:open', { sessionKey })
          }
        },
        reply: settled ? {
          placeholder: chinese ? '回复此对话…' : 'Reply to this conversation…',
            submit: (reply) => {
              if (context.deliverToWindow) {
                context.deliverToWindow('notification:open', { sessionKey, reply }, { reveal: false })
              } else {
                sendToWindow(activeWindow(), 'notification:open', { sessionKey, reply })
              }
            }
          } : undefined
        })
      }).catch((error: unknown) => {
        console.error('[pi-desktop] notification failed:', error)
      })
  })
  supervisor.on('status', (payload: { ownerId: string; status: RuntimeStatus }) => {
    if (payload.status.phase !== 'ready') awaitingText.delete(payload.ownerId)
    flushOwner(payload.ownerId)
    sendToWindow(activeWindow(), 'runtime:status', payload)
  })
  supervisor.on('rekey', (payload: RuntimeRekey) => {
    if (awaitingText.delete(payload.from)) awaitingText.add(payload.to)
    const completion = runCompletions.get(payload.from)
    if (completion && payload.to !== payload.from) {
      runCompletions.delete(payload.from)
      runCompletions.set(payload.to, completion)
    }
    // A draft becomes a file mid-run; the command in flight belongs to the new
    // key, or its end would find no session and earn no notice.
    if (activeRuns.delete(payload.from)) activeRuns.add(payload.to)
    for (const [key, value] of runningShellCommands) {
      if (value.sessionKey !== payload.from) continue
      runningShellCommands.delete(key)
      runningShellCommands.set(shellCommandKey(payload.to, value.toolCallId), {
        ...value,
        sessionKey: payload.to
      })
    }
    flushOwner(payload.from)
    if (payload.to !== payload.from) flushOwner(payload.to)
    flushStderrOwner(payload.from)
    sendToWindow(activeWindow(), 'runtime:rekey', payload)
  })
  supervisor.on('queued', (payload: RuntimeQueueEvent) => {
    sendToWindow(activeWindow(), 'runtime:queue', payload)
  })
  supervisor.on('rename', (payload: { file: string; name: string }) => {
    sendToWindow(activeWindow(), 'sessions:changed', payload)
  })
  supervisor.on('stderr', (payload: { ownerId: string; line: string }) => {
    queueStderr(payload)
  })
  context.memory.on('changed', (state: MemoryState) => {
    sendToWindow(activeWindow(), 'memory:changed', state)
  })
  context.scheduledTasks.on('changed', (tasks: ScheduledTask[]) => {
    sendToWindow(activeWindow(), 'scheduled-tasks:changed', tasks)
  })
  context.imChannels?.on('changed', (channels: ImChannelStatus[]) => {
    sendToWindow(activeWindow(), 'imChannels:changed', channels)
  })
}
