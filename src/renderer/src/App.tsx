import {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import {
  BookText,
  Bot,
  ChevronRight,
  Ellipsis,
  FolderOpen,
  FolderTree,
  PanelRight,
  PanelRightClose,
  PanelRightOpen,
  Search
} from 'lucide-react'
import type { AppMenuAction, InspectorRequest, SessionMeta } from '@shared/types'
import { archiveSessionKey } from '@shared/session-archive'
import { applyAppearance, useAppStore } from './store/useAppStore'
import { collectProjects, sortProjects } from './lib/projects'
import { samePath } from './lib/path'
import { folderPathFromDrop } from './lib/drop-path'
import { Sidebar } from './components/Sidebar'
import { Composer } from './components/Composer'
import { AppToast } from './components/AppToast'
import { UpdateResultDialog } from './components/UpdateResultDialog'
import { ConversationMenu } from './components/ConversationMenu'
import { HoverTip } from './components/HoverTip'
import { OverlayLoading } from './components/OverlayLoading'
import { Welcome } from './components/Welcome'
import { SETTINGS_PAGE_IDS, type SettingsPage } from './lib/settings-pages'
import { AppMenuBar } from './components/AppMenuBar'
import { TaskPanel } from './components/TaskPanel'
import { ToolPanel, type ToolPanelView } from './components/ToolPanel'
import type { LauncherShell } from './components/Launcher'
import type { TerminalRunRequest } from './components/TerminalPanel'
import { FeatureLoading } from './components/FeatureLoading'
import { ErrorBoundary } from './components/ErrorBoundary'
import { Popover } from './components/Popover'
import {
  appUpdateCheckedAt,
  appUpdateInstall,
  availableAppUpdate,
  checkForAppUpdates,
  noteAppUpdateChecked,
  noteAppUpdateCheck,
  notePiCliUpdateChecked,
  notePiCliUpdate,
  piCliUpdateCheckedAt,
  restoreDownloadedAppUpdate,
  restorePersistedAppUpdate,
  startAppUpdateDownload,
  subscribeAvailableAppUpdate
} from './lib/app-update'
import { matchesAnyShortcut, withChordHint, type ShortcutId } from './lib/shortcuts'
import { errorText } from './lib/ipc-error'
import { canvasEmojiSurface, systemRendersEmoji } from './lib/emoji-probe'
import { isEditingField } from './lib/editing-field'
import { activeConversationTitle, findSessionMeta, sessionByFile } from './lib/live-sessions'
import { requestDeleteSession } from './lib/session-delete'
import { OPEN_SIDE_CHAT_EVENT, type SideChatOpenRequest } from './lib/side-chat-context'
import { useT } from './lib/i18n'
import { dismissStartupScreen } from './lib/startup-screen'
import { toggleTaskRail } from './lib/task-rail'
import type { TaskTarget } from './lib/task-registry'
import { installNativeTooltipDisarm } from './lib/native-tooltip'
import { conversationOpening } from './lib/worktree-name'
import { rememberReloadPlace } from './lib/reload-place'
import { lazyDoor } from './lib/lazy-door'
import './styles/side-chat.css'

// Keep the transcript out of the initial welcome bundle.
const Thread = lazyDoor(
  () => import('./components/Thread').then((m) => ({ default: m.Thread })),
  <FeatureLoading />
)
const SubagentStage = lazyDoor(
  () => import('./components/SubagentStage').then((m) => ({ default: m.SubagentStage })),
  <FeatureLoading />
)
const InspectorPanel = lazyDoor(
  () => import('./components/InspectorPanel').then((m) => ({ default: m.InspectorPanel })),
  <FeatureLoading />
)
const TerminalPanel = lazyDoor(
  () => import('./components/TerminalPanel').then((m) => ({ default: m.TerminalPanel })),
  <FeatureLoading />
)
const SideChatPanel = lazyDoor(
  () => import('./components/side-chat/SideChatPanel').then((m) => ({ default: m.SideChatPanel })),
  <FeatureLoading />
)
const ScheduledTasksDialog = lazyDoor(
  () => import('./components/ScheduledTasksDialog').then((m) => ({ default: m.ScheduledTasksDialog })),
  <OverlayLoading />
)
const Marketplace = lazyDoor(
  () => import('./components/Marketplace').then((m) => ({ default: m.Marketplace })),
  <FeatureLoading />
)
const SettingsScreen = lazyDoor(
  () => import('./components/SettingsScreen').then((m) => ({ default: m.SettingsScreen })),
  <FeatureLoading />
)
const BrowserView = lazyDoor(
  () => import('./components/BrowserView').then((m) => ({ default: m.BrowserView })),
  <FeatureLoading />
)
const ImageViewer = lazyDoor(
  () => import('./components/ImageViewer').then((m) => ({ default: m.ImageViewer })),
  <FeatureLoading />
)
const ImageCanvas = lazyDoor(
  () => import('./components/ImageCanvas').then((m) => ({ default: m.ImageCanvas })),
  <FeatureLoading />
)
const SwarmPanel = lazyDoor(
  () => import('./components/SwarmPanel').then((m) => ({ default: m.SwarmPanel })),
  <FeatureLoading />
)
const SessionContextPanel = lazyDoor(
  () => import('./components/SessionContextPanel').then((m) => ({ default: m.SessionContextPanel })),
  <FeatureLoading />
)
const CommandsPanel = lazyDoor(
  () => import('./components/CommandsPanel').then((m) => ({ default: m.CommandsPanel })),
  <FeatureLoading />
)
const ShortcutsDialog = lazyDoor(
  () => import('./components/ShortcutsDialog').then((m) => ({ default: m.ShortcutsDialog })),
  <OverlayLoading />
)
const ExtensionDialog = lazyDoor(() =>
  import('./components/ExtensionDialog').then((m) => ({ default: m.ExtensionDialog }))
)
const LauncherDialog = lazyDoor(
  () => import('./components/Launcher').then((m) => ({ default: m.LauncherDialog })),
  <OverlayLoading />
)
const SessionTreeDialog = lazyDoor(
  () => import('./components/SessionTreeDialog').then((m) => ({ default: m.SessionTreeDialog })),
  <OverlayLoading />
)
const McpDialog = lazyDoor(
  () => import('./components/McpDialog').then((m) => ({ default: m.McpDialog })),
  <OverlayLoading />
)
const EditProjectDialog = lazyDoor(
  () => import('./components/EditProjectDialog').then((m) => ({ default: m.EditProjectDialog })),
  <OverlayLoading />
)
const ProjectTrustDialog = lazyDoor(
  () => import('./components/ProjectTrustDialog').then((m) => ({ default: m.ProjectTrustDialog })),
  <OverlayLoading />
)

import { findSubagentTask, type SubagentSelection } from './lib/subagents'

/** Matches the closing animation in global.css; the panel stays mounted that long. */
const INSPECTOR_EXIT_MS = 200
/** Matches the shell's return fade in global.css, a frame past `--dur-fast`. */
const SETTINGS_RETURN_MS = 140
const AUTOMATIC_UPDATE_INTERVAL_MS = 12 * 60 * 60 * 1000
/**
 * How long a launch waits before its first update check.
 *
 * Both checks reach the network, and the CLI one spawns the bundled agent for its
 * version. On the developer's machine a process start costs 150–200 ms and the
 * registry answers in seconds, so a launch-time check overlaps Pi's own start-up
 * and the first conversation open with work nothing on screen waits for — the
 * `launch-ipc` instrument read it as a 5.3 s handler five seconds into the launch.
 * The reader's own doors (Help → Check for updates, the About page) still answer
 * immediately; this only moves the launch's automatic check out of the way.
 */
const LAUNCH_UPDATE_DELAY_MS = 20_000
const SIDEBAR_MIN_WIDTH = 200
const SIDEBAR_MAX_WIDTH = 460
const SIDEBAR_DEFAULT_WIDTH = 240
const PANEL_MIN_WIDTH = 360
const PANEL_MAX_WIDTH = 760
const PANEL_DEFAULT_WIDTH = 520

function clampWidth(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)))
}

function hasAnyStreamingThread(threads: Record<string, { isStreaming: boolean }>): boolean {
  for (const key in threads) {
    if (threads[key].isStreaming) return true
  }
  return false
}

export default function App() {
  const info = useAppStore((state) => state.info)
  // The task rail answers the conversation on screen (environment, background
  // work, progress, deliverables), so it exists only once that conversation has
  // an item. A new chat is the welcome page with no rail: a
  // registered project is not a conversation, and it must not paint "this
  // conversation has no checklist yet" where no conversation exists. The same
  // `hasItems` gates the rail, its title-bar door and the palette action.
  const hasItems = useAppStore((state) => state.items.length > 0)
  const historyLoading = useAppStore(
    (state) => Boolean(state.activeSessionFile && state.hydratingSessionFile === state.activeSessionFile)
  )
  // A sent turn opens before Pi echoes it back: the prompt has left the composer
  // but nothing is painted yet, and the welcome screen drawn for that window is
  // the exact page a brand new chat shows — the reader saw their message vanish
  // and land back on "what do you want to do today?". An opening run (or the
  // failure that ended one) is that conversation on screen.
  const runOpening = useAppStore((state) => {
    const key = state.activeSessionFile ?? state.draftId
    return key ? conversationOpening(state.threads[key]) : false
  })
  const showThread = hasItems || historyLoading || runOpening
  const isStreaming = useAppStore((state) => state.isStreaming)
  const status = useAppStore((state) => state.status)
  const sessionName = useAppStore((state) => state.piState?.sessionName)
  const projectDialog = useAppStore((state) => state.projectDialog)
  const trustPrompt = useAppStore((state) => state.trustPrompt)
  const openProjectDialog = useAppStore((state) => state.openProjectDialog)
  const closeProjectDialog = useAppStore((state) => state.closeProjectDialog)
  const newChat = useAppStore((state) => state.newChat)
  const openWorkspace = useAppStore((state) => state.openWorkspace)
  const renameSession = useAppStore((state) => state.renameSession)
  const exportSession = useAppStore((state) => state.exportSession)
  const exportSessionMarkdown = useAppStore((state) => state.exportSessionMarkdown)
  const workspace = useAppStore((state) => state.workspace)
  const uiWidgets = useAppStore((state) => state.uiWidgets)
  const uiTitle = useAppStore((state) => state.uiTitle)
  const savedDrawerWidth = useAppStore((state) => state.settings.drawerWidth)
  const savedSidebarWidth = useAppStore((state) => state.settings.sidebarWidth)
  const automaticUpdates = useAppStore((state) => state.settings.automaticUpdates)
  const language = useAppStore((state) => state.settings.language)
  const shortcutBindings = useAppStore((state) => state.settings.shortcutBindings)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const activeSessionFile = useAppStore((state) => state.activeSessionFile)
  const draftId = useAppStore((state) => state.draftId)
  const sessions = useAppStore((state) => state.sessions)
  const switchProject = useAppStore((state) => state.switchProject)
  const isCompacting = useAppStore((state) => Boolean(state.run.compaction))
  const cycleModel = useAppStore((state) => state.cycleModel)
  const cycleThinkingLevel = useAppStore((state) => state.cycleThinkingLevel)
  const compact = useAppStore((state) => state.compact)
  const showToast = useAppStore((state) => state.showToast)
  const refreshInfo = useAppStore((state) => state.refreshInfo)
  const threadsMetaVersion = useAppStore((state) => state.threadsMetaVersion)
  const anySessionStreaming = useMemo(
    () => hasAnyStreamingThread(useAppStore.getState().threads),
    [threadsMetaVersion]
  )

  // The conversation menu is the sidebar row's own list. The title bar's
  // ellipsis opens it for the conversation on screen, so the two doors can
  // never disagree about which actions a conversation has.
  const togglePinSession = useAppStore((state) => state.togglePin)
  const copySessionText = useAppStore((state) => state.copySession)
  const markSessionUnread = useAppStore((state) => state.markSessionUnread)
  const forkSessionFrom = useAppStore((state) => state.forkSessionFrom)
  const duplicateSessionFrom = useAppStore((state) => state.duplicateSessionFrom)
  const archiveSession = useAppStore((state) => state.archiveSession)
  const restoreSession = useAppStore((state) => state.restoreSession)
  const stopConversation = useAppStore((state) => state.stop)
  const pinnedSessions = useAppStore((state) => state.settings.pinnedSessions)
  const archivedSessions = useAppStore((state) => state.settings.archivedSessions)
  const activeMenuState = useAppStore((state) => {
    const key = state.activeSessionFile ?? state.draftId
    const thread = key ? state.threads[key] : undefined
    return `${thread?.isStreaming ? '1' : '0'}|${thread?.run.phase === 'aborting' ? '1' : '0'}`
  })
  const [menuRunning, menuStopping] = activeMenuState.split('|').map((flag) => flag === '1')
  const activePinned = Boolean(activeSessionFile && (pinnedSessions ?? []).includes(activeSessionFile))
  const activeArchived = useMemo(() => {
    if (!activeSessionFile) return false
    const key = archiveSessionKey(activeSessionFile)
    return (archivedSessions ?? []).some((entry) => archiveSessionKey(entry) === key)
  }, [activeSessionFile, archivedSessions])
  const activeSessionKey = activeSessionFile ?? draftId ?? ''
  // The sidebar row is on disk only once the session index lists it, and the
  // title's menu has to answer the same question: a rekeyed draft whose file
  // Pi announced but has not listed yet is still a live chat, not a file.
  const activeSessionOnDisk = useAppStore((state) =>
    Boolean(state.activeSessionFile && sessionByFile(state.sessions, state.activeSessionFile))
  )
  const menuSessionMeta = useCallback((): SessionMeta | undefined => {
    const state = useAppStore.getState()
    const key = state.activeSessionFile
    if (!key) return undefined
    return findSessionMeta(key, state.sessions, state.threads, workspace?.path)
  }, [workspace?.path])
  const copyConversation = useCallback((kind: 'conversation' | 'answer') => {
    const file = useAppStore.getState().activeSessionFile
    if (file) void copySessionText(file, kind)
  }, [copySessionText])
  const forkConversation = useCallback(() => {
    const target = menuSessionMeta()
    if (target) void forkSessionFrom(target)
  }, [forkSessionFrom, menuSessionMeta])
  const duplicateConversation = useCallback(() => {
    const target = menuSessionMeta()
    if (target) void duplicateSessionFrom(target)
  }, [duplicateSessionFrom, menuSessionMeta])
  const toggleArchiveConversation = useCallback(() => {
    const state = useAppStore.getState()
    const file = state.activeSessionFile
    if (!file) return
    if (!activeArchived) {
      void archiveSession(file)
      return
    }
    const key = archiveSessionKey(file)
    const saved = state.settings.archivedSessions?.find((entry) => archiveSessionKey(entry) === key)
    if (saved) void restoreSession(saved)
  }, [activeArchived, archiveSession, restoreSession])
  const setSideChatOpen = useAppStore((state) => state.setSideChatOpen)
  const ensureSideChatForActiveMain = useAppStore((state) => state.ensureSideChatForActiveMain)
  const hasActiveUiRequest = useAppStore((state) =>
    Boolean(
      state.uiRequest ||
        (state.sideChatOpen &&
          state.sideSessionKey &&
          state.threads[state.sideSessionKey]?.uiRequest)
    )
  )
  const t = useT()

  // The settings page has several doors — the launcher, the sidebar button and
  // the app menu can each ask for a section — so the section it should open on
  // is shell state, not a prop the caller forgets.
  const [settingsPage, setSettingsPage] = useState<SettingsPage>('general')
  // The chord that opened settings closes it through the screen's own exit beat
  // (`closeSignal`), so the page can animate out before the shell returns.
  const [settingsCloseSignal, setSettingsCloseSignal] = useState(0)
  // Once settings is gone the shell fades up over the canvas instead of
  // appearing in one frame; this attribute lives for that one beat.
  const [settingsReturning, setSettingsReturning] = useState(false)
  const settingsReturnTimer = useRef<number | null>(null)
  const cancelSettingsReturn = useCallback(() => {
    if (settingsReturnTimer.current !== null) {
      window.clearTimeout(settingsReturnTimer.current)
      settingsReturnTimer.current = null
    }
    setSettingsReturning(false)
  }, [])
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [sidebarSearchSignal, setSidebarSearchSignal] = useState(0)
  const [launcherOpen, setLauncherOpen] = useState(false)
  const [sessionTreeOpen, setSessionTreeOpen] = useState(false)
  const [mcpOpen, setMcpOpen] = useState(false)
  const [extensionDialogMounted, setExtensionDialogMounted] = useState(false)
  // The sidebar icon and the automatic download both read this; the shared
  // module owns the reading, this is only the renderer's subscription to it.
  const [availableUpdate, setAvailableUpdate] = useState(() => availableAppUpdate())
  const deskPage = useAppStore((state) => state.deskPage)
  const setDeskPage = useAppStore((state) => state.setDeskPage)
  // Keep requests in order until the terminal accepts or rejects the write.
  const [terminalRequests, setTerminalRequests] = useState<TerminalRunRequest[]>([])
  const terminalSeqRef = useRef(0)
  const finishTerminalRequest = useCallback((seq: number) => {
    setTerminalRequests((pending) => pending[0]?.seq === seq ? pending.slice(1) : pending)
  }, [])
  // A URL the Browser page was asked to load. `seq` makes the same link twice
  // two loads instead of one the page already shows.
  const [browserUrl, setBrowserUrl] = useState<{ url: string; seq: number } | null>(null)
  const browserSeqRef = useRef(0)
  // The picture the Images page was asked to show. `seq` makes asking for the
  // same picture twice select it again even if the reader moved away.
  const [imageRequest, setImageRequest] = useState<{ path: string; seq: number } | null>(null)
  const [canvasImage, setCanvasImage] = useState<{ workspace?: string; path: string } | null>(null)
  const imageSeqRef = useRef(0)
  // A contextual open request for Side Chat (`Ask Side Chat`, `/side`, presets).
  const [sideChatRequest, setSideChatRequest] = useState<SideChatOpenRequest | null>(null)
  const sideChatSeqRef = useRef(0)
  const [changesOpen, setChangesOpen] = useState(false)
  // A click leaves the pointer on the corner control; the arrow stays hidden
  // until the pointer leaves and comes back.
  const [panelToggleHoverMuted, setPanelToggleHoverMuted] = useState(false)
  // Independent of Tools: a status card column beside the conversation.
  const [taskRailOpen, setTaskRailOpen] = useState(true)
  // When the docked ToolPanel narrows the main stage below 760px, auto-fold
  // the task rail to protect the main reading column unless the user re-opens
  // it as a floating card during that narrow state.
  const [narrowTaskOverride, setNarrowTaskOverride] = useState<boolean | null>(null)
  const [taskPanelMounted, setTaskPanelMounted] = useState(true)
  const taskPanelCloseTimer = useRef<number | null>(null)
  // The Files page's tree aside. The panel header owns its toggle, so the
  // control stays put whether the tree is open or folded away.
  const [fileTreeOpen, setFileTreeOpen] = useState(true)
  const [filesTextSearchOpen, setFilesTextSearchOpen] = useState(false)
  // Keep the panel mounted after its first open. Collapsing it only hides the
  // column: the tabs, the browser page and the terminal stay alive underneath,
  // and opening the panel again shows the same pages. Unmounting here is what
  // used to throw the browser away.
  const [panelMounted, setPanelMounted] = useState(false)
  const [panelClosing, setPanelClosing] = useState(false)
  const [panelConcealed, setPanelConcealed] = useState(false)
  // A folder dragged onto the window is on its way to becoming a project; the
  // overlay says so while the pointer is down.
  const [dropActive, setDropActive] = useState(false)
  // A maximized tool panel covers the conversation; the covered surface is
  // inert until the panel is restored or closed.
  const [panelMaximized, setPanelMaximized] = useState(false)
  const panelCloseTimer = useRef<number | null>(null)
  /** The corner door into the tools panel; a deliberate close returns the keyboard here. */
  const panelToggleRef = useRef<HTMLButtonElement | null>(null)
  // The panel opens on its home page; its pages are a choice made per visit,
  // not a mode that follows the conversation around.
  const [panelView, setPanelView] = useState<ToolPanelView>('start')
  /** The command the Commands page is reading; `null` is its index. */
  const [runTaskTarget, setRunTaskTarget] = useState<TaskTarget | null>(null)
  /**
   * The panel's tools are tabs. Side chat, the terminal and the browser are
   * live pages: once opened they stay mounted while another tab is in front,
   * and collapsing the panel does not throw them away either.
   */
  const [sideChatMounted, setSideChatMounted] = useState(false)
  const [terminalMounted, setTerminalMounted] = useState(false)
  const [browserMounted, setBrowserMounted] = useState(false)
  const inspectorTab: 'changes' | 'files' | 'review' =
    panelView === 'files' ? 'files' : panelView === 'review' ? 'review' : 'changes'
  const [inspectorFile, setInspectorFile] = useState<{ path: string; line?: number } | null>(null)
  // The Files page's open preview survives a visit to another page; the other
  // inspector tabs must not inherit it, because a path there means "the diff of
  // this file". These mirrors let the view-change callback read the state that
  // is current when the tab click happens.
  const panelViewRef = useRef(panelView)
  panelViewRef.current = panelView
  const inspectorFileRef = useRef(inspectorFile)
  inspectorFileRef.current = inspectorFile
  const filesFileRef = useRef<{ path: string; line?: number } | null>(null)
  const [subagentSelection, setSubagentSelection] = useState<SubagentSelection | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [draft, setDraft] = useState('')
  const exportedRef = useRef(false)
  const devCommitOpenedRef = useRef(false)
  // Hold the committed drag width until `updateSettings` resolves so releasing
  // a drag or stepping with the keyboard never snaps back for 1-3 frames.
  const [draggedWidth, setDraggedWidth] = useState<number | null>(null)
  const panelResizeSeqRef = useRef(0)
  const clampedSavedDrawerWidth =
    typeof savedDrawerWidth === 'number' && Number.isFinite(savedDrawerWidth)
      ? clampWidth(savedDrawerWidth, PANEL_MIN_WIDTH, PANEL_MAX_WIDTH)
      : PANEL_DEFAULT_WIDTH
  const drawerWidth = draggedWidth ?? clampedSavedDrawerWidth
  const [draggedSidebar, setDraggedSidebar] = useState<number | null>(null)
  const sidebarResizeSeqRef = useRef(0)
  const clampedSavedSidebarWidth =
    typeof savedSidebarWidth === 'number' && Number.isFinite(savedSidebarWidth)
      ? clampWidth(savedSidebarWidth, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH)
      : SIDEBAR_DEFAULT_WIDTH
  const sidebarWidth = draggedSidebar ?? clampedSavedSidebarWidth
  const [windowWidth, setWindowWidth] = useState(
    typeof window !== 'undefined' ? window.innerWidth : 1280
  )

  useEffect(() => {
    const handleResize = () => setWindowWidth(window.innerWidth)
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])

  // No OS tooltip in this window: the app's own bubble answers a hovering
  // pointer (`HoverTip`), and this guard lifts a title that appears under a
  // pointer already resting — a subtree that mounts there, or an SVG `<title>`.
  useEffect(() => installNativeTooltipDisarm(window), [])

  // Once the shell has painted, load the conversation while the reader
  // composes. A send before this idle slot starts the same loader itself.
  useEffect(() => {
    const idle = requestIdleCallback(Thread.preload)
    return () => cancelIdleCallback(idle)
  }, [])

  /**
   * A folder dropped anywhere on the window opens as a project.
   *
   * The composer already accepts files dropped onto it, and a dialog owns the
   * keyboard; both are left alone. Everything else a folder lands on is the
   * project door.
   */
  useEffect(() => {
    const insideComposer = (target: EventTarget | null): boolean =>
      target instanceof Element && Boolean(target.closest('.composer'))
    const carriesFiles = (event: DragEvent): boolean =>
      Array.from(event.dataTransfer?.types ?? []).includes('Files')
    const onDragOver = (event: DragEvent) => {
      if (event.target instanceof Element && event.target.closest('.image-canvas')) {
        setDropActive(false)
        return
      }
      if (event.defaultPrevented) return
      if (insideComposer(event.target)) {
        // The composer paints its own drop state; the project mark must not
        // sit over the box the reader is aiming at.
        setDropActive(false)
        return
      }
      if (document.querySelector('.modal-layer')) return
      if (!carriesFiles(event)) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
      setDropActive(true)
    }
    const onDragLeave = (event: DragEvent) => {
      // The pointer left the window, not just one element inside it.
      if (!event.relatedTarget) setDropActive(false)
    }
    const onDrop = (event: DragEvent) => {
      setDropActive(false)
      if (event.defaultPrevented || insideComposer(event.target)) return
      const data = event.dataTransfer
      if (!data) return
      const filePaths: string[] = []
      for (const file of Array.from(data.files ?? [])) {
        const filePath = window.pi.fs.pathForFile(file)
        if (filePath) filePaths.push(filePath)
      }
      const path = folderPathFromDrop({
        filePaths,
        uriList: data.getData('text/uri-list'),
        text: data.getData('text/plain')
      })
      if (!path) return
      event.preventDefault()
      const state = useAppStore.getState()
      if (state.workspace && samePath(state.workspace.path, path)) return
      void switchProject(path).catch((error: unknown) => {
        const message = errorText(error)
        showToast(`${t('That folder could not be opened')}: ${message}`, 'error')
      })
    }
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('drop', onDrop)
    }
  }, [showToast, switchProject, t])

  useEffect(() => {
    // Owned by its own effect: the update check below re-runs whenever a run
    // starts or stops, and a restore is a startup read, not a per-run one.
    void restorePersistedAppUpdate()
    // The installer a previous run downloaded stays on disk; putting it back
    // is what makes the icon say "restart to install" before any check answers.
    void restoreDownloadedAppUpdate()
  }, [])

  useEffect(() => subscribeAvailableAppUpdate(setAvailableUpdate), [])

  useEffect(() => {
    // Automatic checking is the reader's choice. With it off, only the manual
    // entries (Help → Check for updates, About settings) reach the network.
    if (automaticUpdates !== true) return
    // A running conversation is left alone.
    if (anySessionStreaming) return

    let running = false
    const checkForUpdates = async () => {
      if (running) return
      running = true
      // The clock lives in the module and is seeded from the last launch's
      // answer (see `restoreUpdateCheckStamps`), so a launch minutes after a
      // check does not fetch again.
      noteAppUpdateChecked()
      try {
        const result = await window.pi.app.checkUpdate()
        // The reading belongs to the module, not to this effect: a check that
        // answers after a dependency changed still described the app as it is,
        // and throwing it away is how a startup check could report nothing.
        noteAppUpdateCheck(result)
      } catch {
        // Transient update errors are retried on the next scheduled check.
      } finally {
        running = false
      }
    }

    // `anySessionStreaming` is a dependency so the check never races a run in
    // progress, but a finished turn flipping it back must not fire a network
    // check of its own. The interval owns the schedule.
    // The gate is read when the timer fires: the clocks are seeded from the
    // stamps asynchronously (`restoreUpdateCheckStamps`), so asking here would
    // schedule the launch check before last launch's answer has been read.
    const launchCheck = window.setTimeout(() => {
      if (Date.now() - appUpdateCheckedAt() < AUTOMATIC_UPDATE_INTERVAL_MS) return
      void checkForUpdates()
    }, LAUNCH_UPDATE_DELAY_MS)
    const interval = window.setInterval(
      () => void checkForUpdates(),
      AUTOMATIC_UPDATE_INTERVAL_MS
    )
    return () => {
      window.clearInterval(interval)
      window.clearTimeout(launchCheck)
    }
  }, [anySessionStreaming, automaticUpdates])

  // The bundled CLI is the agent this app drives, so its version is checked on
  // its own schedule: the switch above decides whether app releases are
  // fetched, not whether the agent is current. An installed build checks the
  // registry too: it may install a newer agent into its own data folder without
  // waiting for the next Pi Desktop release.
  useEffect(() => {
    if (info?.pi.source !== 'bundled') return
    // Replacing the CLI under a running agent would swap the binary mid-run.
    if (anySessionStreaming) return

    let active = true
    let running = false
    const checkPiCli = async () => {
      if (running) return
      running = true
      notePiCliUpdateChecked()
      try {
        const status = await window.pi.app.checkPiCliUpdate()
        // Same rule as above: the reading is the module's. The effect is torn
        // down and rebuilt while `info` and the settings arrive at startup, and
        // an answer that lands in that window must still reach the About page.
        notePiCliUpdate(status)
        if (!active || automaticUpdates !== true || !status.hasUpdate) return
        // Installing the CLI writes a copy the app launches, so it follows the
        // same switch that lets the app fetch a release in the background.
        const upgraded = await window.pi.app.upgradePiCli()
        if (!upgraded.success) return
        // The About page reads the running version from `info`; its badge comes
        // from the CLI reading, which just moved to the version it installed.
        // Like a check, this reading belongs to the module: a run that started
        // while npm was working tears this effect down, and that must not leave
        // the badge offering the update that was already installed.
        notePiCliUpdate({ current: upgraded.version ?? status.latest ?? status.current, hasUpdate: false })
        void refreshInfo()
        if (active) showToast(t('Upgrade completed'))
      } catch {
        // The next scheduled check tries again.
      } finally {
        running = false
      }
    }

    // Read when the timer fires, like the app-release check above: the stamped
    // answer from the previous launch is seeded asynchronously.
    const launchCheck = window.setTimeout(() => {
      if (Date.now() - piCliUpdateCheckedAt() < AUTOMATIC_UPDATE_INTERVAL_MS) return
      void checkPiCli()
    }, LAUNCH_UPDATE_DELAY_MS)
    const interval = window.setInterval(() => void checkPiCli(), AUTOMATIC_UPDATE_INTERVAL_MS)
    return () => {
      active = false
      window.clearInterval(interval)
      window.clearTimeout(launchCheck)
    }
  }, [anySessionStreaming, automaticUpdates, info?.pi.source, refreshInfo, showToast, t])

  // Fetch the release a check found, in the background. The ring on the
  // sidebar icon is the progress; the click that installs is the reader's.
  useEffect(() => {
    if (automaticUpdates !== true || info?.appUpdateSupported !== true) return
    if (!availableUpdate) return
    // A ready or running download is already what a click would install.
    if (appUpdateInstall()?.version === availableUpdate.latest) return
    let active = true
    void startAppUpdateDownload(availableUpdate.latest, {
      supported: true,
      ...(availableUpdate.bytes ? { bytes: availableUpdate.bytes } : {})
    }).then((result) => {
      if (!active) return
      if (result.success) {
        showToast(t('Update downloaded. Restart from the icon beside Settings.'))
        return
      }
      // A dismissed release has no card to carry the failure, and nothing
      // retries on its own: say so once, and the sidebar control stays as the
      // retry.
      showToast(result.error ? t(result.error) : t('Update failed. Please try again.'), 'error')
    })
    return () => {
      active = false
    }
  }, [automaticUpdates, info?.appUpdateSupported, availableUpdate, showToast, t])

  useEffect(() => {
    if (changesOpen) {
      if (panelCloseTimer.current !== null) {
        window.clearTimeout(panelCloseTimer.current)
        panelCloseTimer.current = null
      }
      setPanelMounted(true)
      setPanelClosing(false)
      setPanelConcealed(false)
      return
    }
    if (!panelMounted) return
    setPanelClosing(true)
    panelCloseTimer.current = window.setTimeout(() => {
      panelCloseTimer.current = null
      setPanelClosing(false)
      // Hide, don't unmount. The tabs and the pages they hold (the browser
      // especially) are the reader's, and folding the panel is not closing them.
      setPanelConcealed(true)
    }, INSPECTOR_EXIT_MS)
    return () => {
      if (panelCloseTimer.current !== null) {
        window.clearTimeout(panelCloseTimer.current)
        panelCloseTimer.current = null
      }
    }
  }, [changesOpen, panelMounted])

  // The panel is a conversation surface: its pages read the project and the
  // session on screen. A desk page owns the whole content row, so the panel is
  // closed when one opens — otherwise it would stay as a drawer whose only
  // toggle is not drawn there.
  useEffect(() => {
    if (deskPage) setChangesOpen(false)
  }, [deskPage])

  // Remember where focus stood before opening the full-window settings view so
  // closing it returns keyboard focus to a live control (or its remounted door)
  // rather than stranding the user on `document.body`.
  const prevDeskPageRef = useRef(deskPage)
  const settingsReturnFocusRef = useRef<{ element: HTMLElement | null; selector: string | null } | null>(null)
  useLayoutEffect(() => {
    const previous = prevDeskPageRef.current
    prevDeskPageRef.current = deskPage
    if (previous !== 'settings' && deskPage === 'settings') {
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
      let selector: string | null = null
      if (active?.closest('.sidebar__foot-row')) {
        selector = '.sidebar__foot-row > .sidebar__foot-btn'
      } else if (active?.closest('.composer')) {
        selector = '.composer__input'
      }
      settingsReturnFocusRef.current = active && !active.closest('.settings-screen')
        ? { element: active, selector }
        : { element: null, selector: null }
      return
    }
    // The settings screen is unmounted by a door that leaves for a desk page,
    // and the button that was pressed goes with it. The destination page takes
    // the keyboard rather than leaving it on <body>.
    if (previous === 'settings' && deskPage === 'marketplace') {
      const raf = window.requestAnimationFrame(() => {
        if (useAppStore.getState().deskPage !== 'marketplace') return
        document.querySelector<HTMLElement>('.desk-page')?.focus()
      })
      return () => window.cancelAnimationFrame(raf)
    }
    if (previous === 'settings' && deskPage === null) {
      const target = settingsReturnFocusRef.current
      const raf = window.requestAnimationFrame(() => {
        settingsReturnFocusRef.current = null
        if (useAppStore.getState().deskPage !== null) return
        const current = document.activeElement
        if (current && current !== document.body && !current.closest('.settings-screen')) return
        if (target?.element?.isConnected) {
          target.element.focus()
          // A control inside the concealed tools panel is still connected but
          // no longer focusable, so a failed focus falls through to the doors
          // below instead of leaving the keyboard on <body>.
          if (document.activeElement === target.element) return
        }
        if (target?.selector) {
          const remounted = document.querySelector<HTMLElement>(target.selector)
          if (remounted) {
            remounted.focus()
            return
          }
        }
        document
          .querySelector<HTMLElement>('.composer__input, .sidebar__foot-row > .sidebar__foot-btn, .app-menu__button')
          ?.focus()
      })
      return () => window.cancelAnimationFrame(raf)
    }
    return undefined
  }, [deskPage])

  // Mount a live page on its first visit and keep it afterwards. A tab switch
  // or folding the panel must not reload the browser, kill the shells, or reset
  // Side Chat state.
  useEffect(() => {
    if (panelView === 'side-chat') setSideChatMounted(true)
    if (panelView === 'terminal') setTerminalMounted(true)
    if (panelView === 'browser') setBrowserMounted(true)
  }, [panelView])

  const sideChatActive = Boolean(!deskPage && changesOpen && !panelConcealed && panelView === 'side-chat')

  useEffect(() => {
    setSideChatOpen(sideChatActive)
  }, [sideChatActive, setSideChatOpen])

  useEffect(() => {
    if (!sideChatActive) return
    void ensureSideChatForActiveMain()
  }, [sideChatActive, activeSessionFile, draftId, ensureSideChatForActiveMain])

  // The panel is a column of the grid; it only floats over the conversation
  // when the window is too narrow to give it a column of its own.
  const neededWidth = (sidebarOpen ? sidebarWidth : 0) + drawerWidth + 480
  const inspectorOverlay = windowWidth < neededWidth
  // When the docked right ToolPanel narrows the main stage below 760px,
  // auto-fold `.task-rail` so the main conversation keeps a readable column;
  // restore the user's preference when space returns or the panel closes.
  const mainAvailableWidth =
    windowWidth - (sidebarOpen ? sidebarWidth : 0) - (changesOpen && !inspectorOverlay ? drawerWidth : 0)
  // A floating status card can cover the exact message the inspector just
  // revealed. Fold it for this narrow view without changing the wide preference.
  const floatingRail = mainAvailableWidth <= 760 || windowWidth <= 900
  const narrowMainStage = Boolean(!deskPage && floatingRail)
  const effectiveTaskRailOpen = narrowMainStage ? (narrowTaskOverride ?? false) : taskRailOpen

  useEffect(() => {
    if (!narrowMainStage) setNarrowTaskOverride(null)
  }, [narrowMainStage])

  useEffect(() => {
    if (effectiveTaskRailOpen) {
      if (taskPanelCloseTimer.current !== null) {
        window.clearTimeout(taskPanelCloseTimer.current)
        taskPanelCloseTimer.current = null
      }
      setTaskPanelMounted(true)
      return
    }
    taskPanelCloseTimer.current = window.setTimeout(() => {
      taskPanelCloseTimer.current = null
      setTaskPanelMounted(false)
    }, INSPECTOR_EXIT_MS)
    return () => {
      if (taskPanelCloseTimer.current !== null) {
        window.clearTimeout(taskPanelCloseTimer.current)
        taskPanelCloseTimer.current = null
      }
    }
  }, [effectiveTaskRailOpen])

  useEffect(() => {
    if (hasActiveUiRequest) setExtensionDialogMounted(true)
  }, [hasActiveUiRequest])

  const toggleSidebar = useCallback(() => {
    if (useAppStore.getState().deskPage === 'settings') return
    setSidebarOpen((value) => !value)
  }, [])
  /**
   * A control's tooltip names the chord that also does its job.
   *
   * The binding is the reader's, not the table's default: a rebound shortcut
   * must show up in the tooltip instead of advertising a key the app no longer
   * listens for. The accessible name stays plain — `aria-label` keeps the verb.
   */
  const withChord = useCallback(
    (label: string, id: ShortcutId): string => withChordHint(label, id, shortcutBindings),
    [shortcutBindings]
  )
  const toggleTaskPanel = useCallback(() => {
    if (useAppStore.getState().deskPage === 'settings') return
    // A narrow-stage press is also the reader's preference: syncing the base
    // value keeps the rail where they just put it when the panel closes and the
    // stage widens again. See `lib/task-rail.ts`.
    const next = toggleTaskRail({
      narrow: narrowMainStage,
      narrowOverride: narrowTaskOverride,
      base: taskRailOpen
    })
    setNarrowTaskOverride(next.narrowOverride)
    setTaskRailOpen(next.base)
  }, [narrowMainStage, narrowTaskOverride, taskRailOpen])
  const handleNewChat = useCallback(() => void newChat(), [newChat])
  const handleNewProject = useCallback(
    () => openProjectDialog({ mode: 'create' }),
    [openProjectDialog]
  )
  const handleExportConversation = useCallback(() => {
    void exportSession()
  }, [exportSession])
  const handleExportMarkdown = useCallback(() => void exportSessionMarkdown(), [exportSessionMarkdown])
  const handleOpenSessionTree = useCallback(() => setSessionTreeOpen(true), [])
  const handleCompact = useCallback(() => void compact(), [compact])
  const handleOpenLauncher = useCallback(() => setLauncherOpen(true), [])
  const openSettings = useCallback((page: SettingsPage = 'general') => {
    cancelSettingsReturn()
    setSettingsCloseSignal(0)
    setSettingsPage(page)
    setDeskPage('settings')
  }, [cancelSettingsReturn, setDeskPage])
  const openShortcuts = useCallback(() => setShortcutsOpen(true), [])
  const openAbout = useCallback(() => openSettings('about'), [openSettings])
  /**
   * The conversation search belongs to `Thread`, which owns the query and the
   * hits. Dispatching a custom event works regardless of custom shortcut
   * bindings or macOS/Windows modifier keys.
   */
  const searchConversation = useCallback(() => {
    if (useAppStore.getState().deskPage === 'settings') return
    if (useAppStore.getState().deskPage) setDeskPage(null)
    requestAnimationFrame(() => window.dispatchEvent(new CustomEvent('pi:search-conversation')))
  }, [setDeskPage])
  const closeChanges = useCallback(() => {
    // A close the reader aimed at (the panel's own X, Escape, its last page, the
    // chord that opened it) removes the control that held the keyboard, and the
    // next Tab then starts at the top of the app. The corner toggle is the
    // panel's door in both directions, so focus comes back to it. A close driven
    // from elsewhere — a conversation switch, a desk page — keeps the focus
    // where the reader put it, and a floating panel is a dialog whose own hook
    // already returns focus to the control that opened it.
    const active = document.activeElement
    const fromPanel = active instanceof HTMLElement && Boolean(active.closest('.tool-panel'))
    setChangesOpen(false)
    if (fromPanel && !inspectorOverlay) {
      requestAnimationFrame(() => panelToggleRef.current?.focus())
    }
  }, [inspectorOverlay])
  const handlePanelViewChange = useCallback((view: ToolPanelView) => {
    // The Files page keeps the open file while the reader visits another page;
    // its tree is the way back to the same preview (and the viewer its scroll
    // position). The other inspector pages must not inherit that file.
    if (panelViewRef.current === 'files') {
      filesFileRef.current = inspectorFileRef.current
    }
    if (view === 'files') setInspectorFile(filesFileRef.current)
    else setInspectorFile(null)
    if (view !== 'files') setFilesTextSearchOpen(false)
    // A command target belongs to the page that was opened on it. Leaving the
    // page and coming back shows the index, not a row from a conversation the
    // reader has since moved away from.
    if (view !== 'commands') setRunTaskTarget(null)
    setPanelView(view)
  }, [])
  /**
   * Open one tool of the side panel.
   *
   * `files` is not a view of its own any more: the panel's menu has it, and a
   * request for a changed file lands in the changes tool, so the file viewer
   * still has a panel to be drawn in.
   */
  const openInspector = useCallback((view: ToolPanelView) => {
    setDeskPage(null)
    handlePanelViewChange(view)
    setChangesOpen(true)
  }, [handlePanelViewChange, setDeskPage])
  const openChanges = useCallback(() => openInspector('changes'), [openInspector])
  const openFiles = useCallback(() => openInspector('files'), [openInspector])
  const openBrowser = useCallback(() => openInspector('browser'), [openInspector])
  const openSwarm = useCallback(() => openInspector('swarm'), [openInspector])
  const openImages = useCallback(() => openInspector('images'), [openInspector])
  const openReview = useCallback(() => openInspector('review'), [openInspector])
  /**
   * One command's input and output, in the tool panel.
   *
   * The rail's rows are a glance; the page is the reading. A row from another
   * conversation switches to that conversation first, because the page reads
   * the command from the thread the target names. The target is set before the
   * panel opens, so the page finds it on its first paint.
   */
  const openTask = useCallback(
    async (target: TaskTarget) => {
      const state = useAppStore.getState()
      const activeKey = state.activeSessionFile ?? state.draftId
      if (target.sessionKey !== activeKey) {
        const meta = state.sessions.find((entry) => entry.file === target.sessionKey)
        if (meta) await state.selectSession(meta, 'task-commands')
      }
      setRunTaskTarget(target)
      openInspector('commands')
    },
    [openInspector]
  )
  const openCommands = useCallback(() => {
    setRunTaskTarget(null)
    openInspector('commands')
  }, [openInspector])
  const openSideChat = useCallback(
    (request?: Omit<SideChatOpenRequest, 'seq'> & { seq?: number }) => {
      setDeskPage(null)
      setSideChatMounted(true)
      setPanelView('side-chat')
      setChangesOpen(true)
      if (request) {
        sideChatSeqRef.current += 1
        setSideChatRequest({
          ...request,
          seq: sideChatSeqRef.current
        })
      }
    },
    [setDeskPage]
  )
  const toggleSideChat = useCallback(() => {
    setDeskPage(null)
    if (changesOpen && !panelConcealed && panelView === 'side-chat') {
      // Closing from inside the side chat removes the control that held the
      // keyboard: `closeChanges` hands it back to the panel's corner toggle.
      closeChanges()
      return
    }
    openSideChat({ mode: 'open', focus: true })
  }, [changesOpen, closeChanges, openSideChat, panelConcealed, panelView, setDeskPage])
  /**
   * One child's transcript, opened in the conversation area.
   *
   * The task rail's Subagents rows are the door: a child belongs to the
   * conversation on screen, so the main stage becomes `conversation › child`
   * and the title bar carries the way back. A maximized tool panel covers the
   * conversation, so opening a child restores the stage first.
   */
  const openSubagentTask = useCallback((taskId: string) => {
    setDeskPage(null)
    setSubagentSelection({ sessionKey: activeSessionFile ?? draftId ?? '', taskId })
    if (panelMaximized) closeChanges()
  }, [activeSessionFile, draftId, setDeskPage, panelMaximized, closeChanges])
  /** The conversation name is the index: pressing it returns to the thread. */
  const closeSubagentView = useCallback(() => {
    setSubagentSelection(null)
    // The child's transcript replaced the conversation. The title bar button
    // that opened this view is gone with it, so hand the keyboard to the
    // transcript the reader is returning to instead of dropping focus on body.
    window.requestAnimationFrame(() => {
      document.querySelector<HTMLElement>('.thread')?.focus()
    })
  }, [])
  /**
   * A child belongs to the conversation it was opened from: switching
   * conversations, starting a new chat or opening a desk page returns to the
   * conversation on screen instead of leaving another conversation's child
   * over a transcript it does not belong to.
   */
  useEffect(() => {
    setSubagentSelection(null)
  }, [activeSessionFile, draftId, deskPage, workspace?.path])
  /** `Ctrl+\`` and the title bar: show the terminal, or close it if it is up. */
  const toggleTerminal = useCallback(() => {
    setDeskPage(null)
    if (changesOpen && panelView === 'terminal') {
      // Focus is in the shell, which is about to go: hand the keyboard back to
      // the panel's corner toggle instead of dropping it on <body>.
      closeChanges()
      return
    }
    setPanelView('terminal')
    setChangesOpen(true)
  }, [changesOpen, closeChanges, panelView, setDeskPage])
  const openGeneralSettings = useCallback(() => openSettings(), [openSettings])
  const toggleMarketplace = useCallback(() => {
    if (useAppStore.getState().deskPage === 'marketplace') {
      setDeskPage(null)
      return
    }
    cancelSettingsReturn()
    setDeskPage('marketplace')
  }, [cancelSettingsReturn, setDeskPage])
  const toggleScheduledTasks = useCallback(() => {
    if (useAppStore.getState().deskPage === 'scheduled') {
      setDeskPage(null)
      return
    }
    cancelSettingsReturn()
    setDeskPage('scheduled')
  }, [cancelSettingsReturn, setDeskPage])
  // `Ctrl+,` toggles: a chord that could only open would leave no way back.
  // Closing asks the mounted screen for its exit beat; if its chunk is still
  // loading there is nothing to animate, so the window comes back at once.
  const toggleSettings = useCallback(() => {
    if (useAppStore.getState().deskPage === 'settings') {
      if (document.querySelector('.settings-screen')) setSettingsCloseSignal((value) => value + 1)
      else setDeskPage(null)
      return
    }
    cancelSettingsReturn()
    setSettingsCloseSignal(0)
    setDeskPage('settings')
  }, [cancelSettingsReturn, setDeskPage])
  const openMarketplace = useCallback(() => {
    cancelSettingsReturn()
    setDeskPage('marketplace')
  }, [cancelSettingsReturn, setDeskPage])
  const openScheduledTasks = useCallback(() => {
    cancelSettingsReturn()
    setDeskPage('scheduled')
  }, [cancelSettingsReturn, setDeskPage])
  const closeLauncher = useCallback(() => setLauncherOpen(false), [])
  // SettingsScreen calls this once its own exit beat has landed; the restored
  // shell then fades up instead of cutting in.
  const closeSettings = useCallback(() => {
    setDeskPage(null)
    setSettingsReturning(true)
    if (settingsReturnTimer.current !== null) window.clearTimeout(settingsReturnTimer.current)
    settingsReturnTimer.current = window.setTimeout(() => {
      settingsReturnTimer.current = null
      setSettingsReturning(false)
    }, SETTINGS_RETURN_MS)
  }, [setDeskPage])
  const closeShortcuts = useCallback(() => setShortcutsOpen(false), [])
  const closeSessionTree = useCallback(() => setSessionTreeOpen(false), [])
  const closeMcp = useCallback(() => setMcpOpen(false), [])

  // Opening any page during the return fade takes the shell's attention, and
  // the fade must not run on the page that just arrived.
  useEffect(() => {
    if (deskPage !== null) cancelSettingsReturn()
  }, [deskPage, cancelSettingsReturn])
  useEffect(
    () => () => {
      if (settingsReturnTimer.current !== null) {
        window.clearTimeout(settingsReturnTimer.current)
        settingsReturnTimer.current = null
      }
    },
    []
  )

  // A different project is a different Files page: an old preview is not a
  // place the reader can return to.
  useEffect(() => {
    filesFileRef.current = null
    setInspectorFile(null)
    setImageRequest(null)
  }, [workspace?.path])
  useEffect(() => {
    if (panelView !== 'canvas') setCanvasImage(null)
  }, [panelView])
  const handlePanelResize = useCallback((width: number) => {
    panelResizeSeqRef.current += 1
    setDraggedWidth(clampWidth(width, PANEL_MIN_WIDTH, PANEL_MAX_WIDTH))
  }, [])
  const handlePanelResizeEnd = useCallback(
    (width: number) => {
      const clamped = clampWidth(width, PANEL_MIN_WIDTH, PANEL_MAX_WIDTH)
      const seq = ++panelResizeSeqRef.current
      setDraggedWidth(clamped)
      void updateSettings({ drawerWidth: clamped }).finally(() => {
        if (panelResizeSeqRef.current === seq) setDraggedWidth(null)
      })
    },
    [updateSettings]
  )
  const toggleFileTree = useCallback(() => setFileTreeOpen((open) => !open), [])
  const toggleFilesTextSearch = useCallback(() => setFilesTextSearchOpen((open) => !open), [])
  const handleSidebarResize = useCallback((nextWidth: number) => {
    sidebarResizeSeqRef.current += 1
    setDraggedSidebar(clampWidth(nextWidth, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH))
  }, [])
  const handleSidebarResizeEnd = useCallback(
    (nextWidth: number) => {
      const clamped = clampWidth(nextWidth, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH)
      const seq = ++sidebarResizeSeqRef.current
      setDraggedSidebar(clamped)
      void updateSettings({ sidebarWidth: clamped }).finally(() => {
        if (sidebarResizeSeqRef.current === seq) setDraggedSidebar(null)
      })
    },
    [updateSettings]
  )
  const togglePanelFromCorner = useCallback(() => {
    if (useAppStore.getState().deskPage === 'settings') return
    if (changesOpen) {
      closeChanges()
      return
    }
    setDeskPage(null)
    setChangesOpen(true)
  }, [changesOpen, closeChanges, setDeskPage])
  const filesPanelAction = useMemo(
    () => (
      <>
        <button
          type="button"
          className="tool-panel__action"
          aria-label={t('Search inside the project files')}
          title={t('Search inside the project files')}
          aria-pressed={filesTextSearchOpen}
          data-active={filesTextSearchOpen || undefined}
          onClick={toggleFilesTextSearch}
        >
          <Search size={15} strokeWidth={1.7} />
        </button>
        <button
          type="button"
          className="tool-panel__action"
          aria-label={fileTreeOpen ? t('Hide file tree') : t('Show file tree')}
          title={fileTreeOpen ? t('Hide file tree') : t('Show file tree')}
          aria-pressed={fileTreeOpen}
          data-active={fileTreeOpen || undefined}
          onClick={toggleFileTree}
        >
          <FolderTree size={16} strokeWidth={1.7} />
        </button>
      </>
    ),
    [fileTreeOpen, filesTextSearchOpen, t, toggleFileTree, toggleFilesTextSearch]
  )
  const launcherShell = useMemo<LauncherShell>(
    () => ({
      sidebarOpen,
      sidebarAvailable: deskPage !== 'settings',
      toggleSidebar,
      openSettings,
      openShortcuts,
      openMarketplace,
      openScheduledTasks,
      // The palette's toggles are the corner controls' own actions, so the two
      // doors cannot disagree about what "open" means.
      panelOpen: changesOpen && !panelConcealed,
      panelAvailable: deskPage !== 'settings',
      togglePanel: togglePanelFromCorner,
      railOpen: effectiveTaskRailOpen,
      railAvailable: hasItems && !deskPage,
      toggleRail: toggleTaskPanel,
      conversationAvailable: deskPage !== 'settings',
      renameAvailable: !deskPage && !subagentSelection
    }),
    [
      sidebarOpen,
      toggleSidebar,
      openSettings,
      openShortcuts,
      openMarketplace,
      openScheduledTasks,
      changesOpen,
      panelConcealed,
      togglePanelFromCorner,
      effectiveTaskRailOpen,
      hasItems,
      deskPage,
      subagentSelection,
      toggleTaskPanel
    ]
  )

  // The sidebar lists disk sessions plus live threads, so a chat Pi has not
  // flushed yet still has a name there. The title bar must resolve the same
  // row, or it falls back to the project name while the sidebar shows the
  // conversation's first prompt. Recompute only on session/metadata changes
  // instead of scanning every streaming text delta at 60fps.
  const conversationTitle = useMemo(() => {
    const state = useAppStore.getState()
    return activeConversationTitle(state.sessions, state.threads, activeSessionFile ?? draftId)
  }, [sessions, threadsMetaVersion, activeSessionFile, draftId, sessionName, hasItems])
  const title = sessionName || conversationTitle || workspace?.name || 'Pi Desktop'

  // While a child is open the title bar is the index: the conversation name,
  // then the child it opened. The task lives in the owning conversation, which
  // may be a background one, so it is resolved the same way the stage does.
  const subagentTask = useAppStore((state) => {
    if (!subagentSelection) return undefined
    const activeKey = state.activeSessionFile ?? state.draftId ?? ''
    const items = subagentSelection.sessionKey === activeKey
      ? state.items
      : state.threads[subagentSelection.sessionKey]?.items
    const direct = findSubagentTask(items, subagentSelection.taskId)
    if (direct) return direct
    if (subagentSelection.sessionKey !== activeKey && !state.threads[subagentSelection.sessionKey]) {
      return findSubagentTask(state.items, subagentSelection.taskId)
    }
    return undefined
  })

  const canRename = Boolean(hasItems || activeSessionFile || sessionName)

  useEffect(() => {
    if (deskPage || subagentSelection) setRenaming(false)
  }, [deskPage, subagentSelection])

  const startRename = useCallback(() => {
    if (deskPage || subagentSelection || !(hasItems || activeSessionFile || sessionName)) return
    setDraft(sessionName || conversationTitle || '')
    setRenaming(true)
  }, [deskPage, subagentSelection, hasItems, activeSessionFile, sessionName, conversationTitle])

  const handleSaveRename = useCallback(() => {
    setRenaming(false)
    const trimmed = draft.trim()
    const currentName = sessionName || conversationTitle || ''
    if (trimmed && trimmed !== currentName) {
      void renameSession(trimmed)
    }
  }, [draft, sessionName, conversationTitle, renameSession])

  useLayoutEffect(() => {
    window.pi.app.startupReady()
    dismissStartupScreen()
  }, [])

  // A window reload (the crash recovery, or a reload the reader asked for) is
  // the same window coming back, not a launch — it must return to the
  // conversation it was reading. `bootstrap` reads this record; the effect
  // writes it after bootstrap because main.tsx waits to mount the shell.
  // `sessionStorage` dies with the window, so a launch still starts a new chat.
  useEffect(() => {
    rememberReloadPlace({
      version: 1,
      workspace: workspace?.path ?? null,
      sessionFile: activeSessionFile ?? null,
      draftId: draftId ?? null
    })
  }, [workspace?.path, activeSessionFile, draftId])

  // Chromium can fail to find the platform emoji font through a broken
  // registry entry (this Windows image has Segoe UI Emoji registered with an
  // empty path). The main process hands us the font bytes; registering them
  // through the FontFace API makes every emoji in the UI draw instead of a
  // tofu box, without bundling a copyrighted system font.
  useEffect(() => {
    // Ask first: the font is 10 MB, and on a machine whose system font works the
    // read, the bridge copy and the parse are pure waste (see `emoji-probe.ts`).
    if (systemRendersEmoji(canvasEmojiSurface())) return
    let cancelled = false
    void window.pi.app
      .emojiFont()
      .then(async (data) => {
        if (!data || cancelled) return
        try {
          const face = new FontFace('Pi Desktop Emoji', new Uint8Array(data).buffer)
          await face.load()
          if (!cancelled) document.fonts.add(face)
        } catch {
          /* The CSS fallback stack still works when the OS has no emoji font. */
        }
      })
      .catch(() => {
        /* The bridge is optional for this visual enhancement. */
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    const query = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => {
      const { settings, info } = useAppStore.getState()
      if ((info?.forcedTheme ?? settings.theme) === 'system') {
        applyAppearance(settings, info?.forcedTheme)
      }
    }
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])

  useEffect(() => {
    const root = document.documentElement
    root.lang = language
    const platform = useAppStore.getState().info?.platform
    if (platform) root.dataset.platform = platform
  }, [info, language])

  // Development aid: open the changes drawer for screenshots.
  useEffect(() => {
    const dev = (
      window as unknown as {
        __piDesktopDev?: {
          openChanges?: boolean
          openFiles?: boolean
          openFile?: string
          session?: string
          settings?: boolean
          openTerminal?: boolean
          openSideChat?: boolean
        }
      }
    ).__piDesktopDev
    if (dev?.openSideChat) openSideChat({ mode: 'open' })
    if (dev?.openTerminal) openInspector('terminal')
    if (dev?.settings) {
      setDeskPage('settings')
      return
    }
    if (dev?.openFile) {
      setPanelView('files')
      setChangesOpen(true)
      return
    }
    if (dev?.openFiles) {
      setPanelView('files')
      setChangesOpen(true)
      return
    }
    if (dev?.openChanges) {
      setPanelView('changes')
      setChangesOpen(true)
    }
  }, [openInspector, openSideChat, setDeskPage])

  useEffect(() => {
    const dev = (window as unknown as { __piDesktopDev?: { commit?: boolean } }).__piDesktopDev
    if (!dev?.commit || !workspace || devCommitOpenedRef.current) return
    devCommitOpenedRef.current = true
    setPanelView('changes')
    setChangesOpen(true)
    useAppStore.getState().requestCommit()
  }, [workspace])

  // Development aid: resume a specific session so screenshots can show a
  // conversation that already has content.
  useEffect(() => {
    const dev = (window as unknown as { __piDesktopDev?: { session?: string } }).__piDesktopDev
    if (!dev?.session || !workspace) return
    void openWorkspace(workspace, dev.session, 'screenshot-resume')
  }, [workspace, openWorkspace])

  // Development aid: exercise the export path once the session has content.
  useEffect(() => {
    const dev = (
      window as unknown as { __piDesktopDev?: { export?: boolean } }
    ).__piDesktopDev
    if (!dev?.export || exportedRef.current) return
    if (!hasItems || isStreaming) return
    exportedRef.current = true
    void exportSession()
  }, [hasItems, isStreaming, exportSession])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.ctrlKey || event.metaKey
      const matches = (id: ShortcutId) =>
        matchesAnyShortcut(event, id, shortcutBindings)
      const launcherToggle = launcherOpen && matches('command-palette')
      // A blocking question is not a modal any more — it docks above the
      // composer — but until it is answered it still owns the next step of the
      // screen, so the chords that change the view stay out of it.
      if (document.querySelector('[aria-modal="true"], .composer-ask .modal') && !launcherToggle) {
        // The chord that opened a layer closes it again, from anywhere inside
        // it: a modal used to swallow every chord but the launcher's, so
        // `Ctrl+,` could open Settings and never close it.
        if (shortcutsOpen && matches('shortcut-list')) {
          event.preventDefault()
          closeShortcuts()
          return
        }
        if (sessionTreeOpen && matches('session-tree')) {
          event.preventDefault()
          closeSessionTree()
          return
        }
        if (document.getElementById('conversation-search-dialog') && matches('search-chats')) {
          event.preventDefault()
          window.dispatchEvent(new CustomEvent('pi:close-search-dialog'))
          return
        }
        return
      }
      // The palette has the keyboard while it is open — only the chord that
      // closes it again stays alive.
      if (launcherOpen && !launcherToggle) return
      // A single-line field owns the keyboard for shortcuts that change the
      // view: `Ctrl+N` in a project rename used to start a new chat and throw
      // the typed name away. A task prompt is the same story. Chords that open
      // a layer (the palette, settings, the shortcut list, the session tree)
      // still work, and the composer is the one textarea whose chords are part
      // of writing a prompt.
      if (
        isEditingField(document.activeElement) &&
        !matches('command-palette') &&
        !matches('open-settings') &&
        !matches('shortcut-list') &&
        !matches('session-tree') &&
        // The page strip is view navigation, not typing: Ctrl+Tab keeps working
        // from the box the reader is in, the way a browser's tab switch does.
        !matches('previous-page') &&
        !matches('next-page') &&
        // The terminal is a field to every other chord, but its own toggle has
        // to keep working from inside it: opening it moves the keyboard there,
        // and without this the only way back out was the pointer.
        !matches('toggle-terminal')
      ) return
      // `Ctrl+Tab` walks the tool panel's open pages, the browser convention;
      // the panel owns the strip, so it answers the request.
      if (matches('previous-page') || matches('next-page')) {
        if (useAppStore.getState().deskPage === 'settings') return
        event.preventDefault()
        window.dispatchEvent(
          new CustomEvent('pi:step-page', {
            detail: { step: matches('next-page') ? 1 : -1 }
          })
        )
        return
      }
      // `Ctrl+Alt+↑/↓` walks the conversations the sidebar is drawing: the
      // sidebar owns the row order (project folds, pins, the archived filter),
      // so it answers the request rather than the shell guessing at a list.
      if (matches('previous-chat') || matches('next-chat')) {
        if (useAppStore.getState().deskPage === 'settings') return
        event.preventDefault()
        window.dispatchEvent(
          new CustomEvent('pi:step-conversation', {
            detail: { step: matches('next-chat') ? 1 : -1 }
          })
        )
        return
      }
      if (matches('new-chat')) {
        if (useAppStore.getState().deskPage === 'settings') return
        event.preventDefault()
        void newChat()
        return
      }
      if (matches('toggle-sidebar')) {
        event.preventDefault()
        toggleSidebar()
        return
      }
      // The two side surfaces had only their corner buttons; these chords are
      // the same handlers, so the shortcuts list and the buttons cannot drift.
      if (matches('toggle-tools-panel')) {
        event.preventDefault()
        togglePanelFromCorner()
        return
      }
      if (matches('toggle-task-rail')) {
        event.preventDefault()
        toggleTaskPanel()
        return
      }
      // The four panel pages the View menu lists had no chord of their own:
      // opening one meant the menu, the launcher or the panel strip.
      if (matches('open-changes')) {
        event.preventDefault()
        openChanges()
        return
      }
      if (matches('open-files')) {
        event.preventDefault()
        openFiles()
        return
      }
      if (matches('open-browser')) {
        event.preventDefault()
        openBrowser()
        return
      }
      if (matches('open-images')) {
        event.preventDefault()
        openImages()
        return
      }
      if (matches('open-swarm')) {
        event.preventDefault()
        openSwarm()
        return
      }
      if (matches('open-review')) {
        event.preventDefault()
        openReview()
        return
      }
      if (matches('open-commands')) {
        event.preventDefault()
        openCommands()
        return
      }
      // The desk pages live beside the conversation, not in the panel; they
      // toggle, because a chord that could only open would leave no way back.
      if (matches('open-scheduled')) {
        event.preventDefault()
        toggleScheduledTasks()
        return
      }
      if (matches('open-marketplace')) {
        event.preventDefault()
        toggleMarketplace()
        return
      }
      // The conversation search had one door — a button in the sidebar head —
      // so a collapsed sidebar (or a reader without a pointer) could not reach
      // it. This chord opens the sidebar and asks it for the dialog.
      if (matches('search-chats')) {
        event.preventDefault()
        if (useAppStore.getState().deskPage === 'settings') setDeskPage(null)
        setSidebarOpen(true)
        setSidebarSearchSignal((value) => value + 1)
        return
      }
      if (matches('focus-composer')) {
        if (useAppStore.getState().deskPage === 'settings') return
        event.preventDefault()
        window.dispatchEvent(new CustomEvent('pi:focus-composer'))
        return
      }
      // `Ctrl+,` is the conventional chord for preferences across editors; the
      // settings page is a page of this window, so the chord toggles it.
      if (matches('open-settings')) {
        event.preventDefault()
        toggleSettings()
        return
      }
      // `Ctrl+Shift+L` toggles Side Chat alongside the conversation.
      if (matches('toggle-side-chat')) {
        event.preventDefault()
        toggleSideChat()
        return
      }
      // `Ctrl+\`` is the terminal, in every editor that has one: the side
      // panel opens on it, or closes when it is already showing.
      if (matches('toggle-terminal')) {
        event.preventDefault()
        toggleTerminal()
        return
      }
      if (matches('shortcut-list')) {
        event.preventDefault()
        setShortcutsOpen((value) => !value)
        return
      }
      // `Ctrl+Shift+P` opens the launcher, where everything the app can do
      // is one search away.
      if (matches('command-palette')) {
        event.preventDefault()
        setLauncherOpen((value) => !value)
        return
      }
      // `Ctrl+Shift+T` shows the branches of the conversation.
      if (matches('session-tree')) {
        const { deskPage: currentDeskPage, items: currentItems } = useAppStore.getState()
        if (currentDeskPage === 'settings' || !currentItems.length) return
        event.preventDefault()
        setSessionTreeOpen((value) => !value)
        return
      }
      // `Ctrl+P` and `Ctrl+T` walk through the models and the reasoning
      // levels, scoped to Side Chat when focus is inside the side surface.
      if (matches('next-model')) {
        if (useAppStore.getState().deskPage === 'settings') return
        event.preventDefault()
        const inSide = Boolean(
          document.activeElement?.closest('[data-conversation-surface="side"]')
        )
        void cycleModel(1, inSide ? useAppStore.getState().sideSessionKey : undefined)
        return
      }
      if (matches('next-thinking')) {
        if (useAppStore.getState().deskPage === 'settings') return
        event.preventDefault()
        const inSide = Boolean(
          document.activeElement?.closest('[data-conversation-surface="side"]')
        )
        void cycleThinkingLevel(1, inSide ? useAppStore.getState().sideSessionKey : undefined)
        return
      }
      // `Ctrl+1` … `Ctrl+9` jump to the n-th project of the sidebar.
      if (mod && !event.shiftKey && !event.altKey && /^[1-9]$/.test(event.key)) {
        const { deskPage: currentDeskPage, sessions, settings: storeSettings } = useAppStore.getState()
        if (currentDeskPage === 'settings') return
        const index = Number(event.key) - 1
        const projects = sortProjects(
          collectProjects(
            storeSettings.workspaces,
            sessions,
            storeSettings.hiddenProjects,
            storeSettings.projectOrder
          )
        )
        const target = projects[index]
        if (!target) return
        event.preventDefault()
        void switchProject(target.path, { allowWhileRunning: true })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    const onShowShortcuts = () => setShortcutsOpen(true)
    window.addEventListener('pi:show-shortcuts', onShowShortcuts)
    const onRenameSession = () => startRename()
    window.addEventListener('pi:rename-session', onRenameSession)
    // The command palette and the thread can ask for one tool of the panel.
    // Browser Use's in-app target: the main process asks for the Browser page
    // and hands it the URL the harness is about to work on. This is the same
    // door the reader's "open in app" links take, so the page's address bar,
    // history and zoom all follow the agent's navigation.
    const offOpenBrowserPanel =
      window.pi?.browserUse?.onOpenPanel?.(({ url }) => {
        setDeskPage(null)
        browserSeqRef.current += 1
        setBrowserUrl({ url, seq: browserSeqRef.current })
        handlePanelViewChange('browser')
        setChangesOpen(true)
      }) ?? (() => {})
    const onOpenInspector = (event: Event) => {
      const request = (event as CustomEvent<InspectorRequest>).detail
      // A desk page owns the content row; opening a conversation tool has to
      // leave it first, or the panel would be drawn over an unrelated page.
      setDeskPage(null)
      if (request?.tab === 'context') {
        handlePanelViewChange('context')
        setChangesOpen(true)
        return
      }
      if (request?.tab === 'side-chat') {
        openSideChat({ mode: 'open', focus: true })
        return
      }
      if (request?.tab === 'browser') {
        // A link the reader chose to open inside the app: switch the panel to
        // its Browser page and hand that page the URL to load.
        if (request.url) {
          browserSeqRef.current += 1
          setBrowserUrl({ url: request.url, seq: browserSeqRef.current })
        }
        handlePanelViewChange('browser')
        setChangesOpen(true)
        return
      }
      if (request?.tab === 'images') {
        // A deliverable picture goes to the renderer, not the Files viewer.
        if (request.image) {
          imageSeqRef.current += 1
          setImageRequest({ path: request.image, seq: imageSeqRef.current })
        }
        handlePanelViewChange('images')
        setChangesOpen(true)
        return
      }
      const targetTab =
        request?.tab === 'files' ? 'files' : request?.tab === 'review' ? 'review' : 'changes'
      if (panelViewRef.current === 'files' && targetTab !== 'files') {
        filesFileRef.current = inspectorFileRef.current
      }
      setPanelView(targetTab)
      // A request without a file means the list/empty state; keeping the previous
      // preview would leave the panel showing that file instead of the list.
      const nextFile = request?.file ? { path: request.file, line: request.line } : null
      if (targetTab === 'files') filesFileRef.current = nextFile
      setInspectorFile(nextFile)
      if (targetTab !== 'files') setFilesTextSearchOpen(false)
      setChangesOpen(true)
    }
    window.addEventListener('pi:open-inspector', onOpenInspector)
    // Contextual doors, slash command `/side`, and the launcher can open Side Chat.
    const onOpenSideChat = (event: Event) => {
      const detail = (event as CustomEvent<SideChatOpenRequest | undefined>).detail
      if (detail?.mode === 'toggle' && !detail.reference && !detail.prompt) {
        toggleSideChat()
        return
      }
      openSideChat(detail ?? { mode: 'open', focus: true })
    }
    window.addEventListener(OPEN_SIDE_CHAT_EVENT, onOpenSideChat)
    // The command palette and the shortcuts dialog can open the drawer too.
    // The command palette and the shortcuts dialog can open the terminal too.
    const onToggleTerminal = () => toggleTerminal()
    window.addEventListener('pi:toggle-terminal', onToggleTerminal)
    // A card in the transcript can hand a command to the drawer: the drawer is
    // mounted here, so the card announces the command instead of calling it.
    const onTerminalRun = (event: Event) => {
      const command = (event as CustomEvent<{ command?: string }>).detail?.command
      if (typeof command !== 'string' || !command.trim()) return
      setDeskPage(null)
      terminalSeqRef.current += 1
      const request = {
        command,
        cwd: useAppStore.getState().workspace?.path ?? '',
        seq: terminalSeqRef.current
      }
      setTerminalRequests((pending) => [...pending, request])
      setPanelView('terminal')
      setChangesOpen(true)
    }
    window.addEventListener('pi:terminal-run', onTerminalRun)
    // The launcher and the `/tree` command ask for the branch dialog.
    const onOpenSessionTree = () => {
      const { deskPage: currentDeskPage, items: currentItems } = useAppStore.getState()
      if (currentDeskPage === 'settings' || !currentItems.length) return
      setSessionTreeOpen(true)
    }
    window.addEventListener('pi:open-session-tree', onOpenSessionTree)
    const onOpenLauncher = () => setLauncherOpen(true)
    window.addEventListener('pi:open-launcher', onOpenLauncher)
    // The composer's add menu, welcome banner, and model picker lead to settings.
    const onOpenSettingsEvent = (event: Event) => {
      const page = (event as CustomEvent<{ page?: SettingsPage } | undefined>).detail?.page
      openSettings(page && SETTINGS_PAGE_IDS.includes(page) ? page : 'general')
    }
    window.addEventListener('pi:open-settings', onOpenSettingsEvent)
    // The launcher and the `/mcp` command ask for the server list.
    const onOpenMcp = () => setMcpOpen(true)
    window.addEventListener('pi:open-mcp', onOpenMcp)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('pi:show-shortcuts', onShowShortcuts)
      window.removeEventListener('pi:rename-session', onRenameSession)
      window.removeEventListener('pi:open-inspector', onOpenInspector)
      offOpenBrowserPanel()
      window.removeEventListener(OPEN_SIDE_CHAT_EVENT, onOpenSideChat)
      window.removeEventListener('pi:toggle-terminal', onToggleTerminal)
      window.removeEventListener('pi:terminal-run', onTerminalRun)
      window.removeEventListener('pi:open-session-tree', onOpenSessionTree)
      window.removeEventListener('pi:open-launcher', onOpenLauncher)
      window.removeEventListener('pi:open-settings', onOpenSettingsEvent)
      window.removeEventListener('pi:open-mcp', onOpenMcp)
    }
  }, [
    newChat,
    toggleSidebar,
    togglePanelFromCorner,
    toggleTaskPanel,
    openChanges,
    openFiles,
    openBrowser,
    openImages,
    openSwarm,
    openReview,
    openCommands,
    toggleScheduledTasks,
    toggleMarketplace,
    openSettings,
    shortcutBindings,
    switchProject,
    launcherOpen,
    cycleModel,
    cycleThinkingLevel,
    startRename,
    toggleTerminal,
    openSideChat,
    toggleSideChat,
    handlePanelViewChange,
    setDeskPage,
    shortcutsOpen,
    sessionTreeOpen,
    toggleSettings,
    closeShortcuts,
    closeSessionTree
  ])

  // Forwarded app-level toggles from a focused `<webview>` guest.
  useEffect(() => {
    const offBrowserShortcut = window.pi?.browser?.onShortcut?.((action) => {
      if (action === 'command-palette') {
        setLauncherOpen((value) => !value)
      } else if (action === 'toggle-terminal') {
        toggleTerminal()
      } else if (action === 'open-settings') {
        openSettings()
      } else if (action === 'toggle-sidebar') {
        if (useAppStore.getState().deskPage !== 'settings') toggleSidebar()
      }
    })
    return () => offBrowserShortcut?.()
  }, [openSettings, toggleSidebar, toggleTerminal])

  // Dispatch actions from the native macOS application menu to the same shell
  // callbacks that `AppMenuBar` uses.
  useEffect(() => {
    const offMenuAction = window.pi?.app?.onMenuAction?.((action: AppMenuAction) => {
      switch (action) {
        case 'new-chat':
          handleNewChat()
          break
        case 'new-project':
          handleNewProject()
          break
        case 'export-html':
          if (useAppStore.getState().items.length > 0) handleExportConversation()
          break
        case 'export-markdown':
          if (useAppStore.getState().items.length > 0) handleExportMarkdown()
          break
        case 'settings':
          openSettings()
          break
        case 'toggle-sidebar':
          if (useAppStore.getState().deskPage !== 'settings') toggleSidebar()
          break
        case 'toggle-tools-panel':
          if (useAppStore.getState().deskPage !== 'settings') togglePanelFromCorner()
          break
        case 'toggle-task-panel':
          if (useAppStore.getState().deskPage !== 'settings') toggleTaskPanel()
          break
        case 'toggle-side-chat':
          toggleSideChat()
          break
        case 'open-changes':
          openChanges()
          break
        case 'open-review':
          openReview()
          break
        case 'open-files':
          openFiles()
          break
        case 'open-browser':
          openBrowser()
          break
        case 'open-images':
          openImages()
          break
        case 'open-swarm':
          openSwarm()
          break
        case 'toggle-terminal':
          toggleTerminal()
          break
        case 'open-scheduled':
          openScheduledTasks()
          break
        case 'open-marketplace':
          openMarketplace()
          break
        case 'session-tree':
          if (useAppStore.getState().deskPage !== 'settings' && useAppStore.getState().items.length > 0) {
            handleOpenSessionTree()
          }
          break
        case 'search-conversation':
          if (useAppStore.getState().deskPage !== 'settings' && useAppStore.getState().items.length > 0) {
            searchConversation()
          }
          break
        case 'compact': {
          const current = useAppStore.getState()
          if (current.deskPage !== 'settings' && current.items.length > 0 && current.status.phase === 'ready' && !current.run.compaction) {
            handleCompact()
          }
          break
        }
        case 'shortcuts':
          openShortcuts()
          break
        case 'command-palette':
          handleOpenLauncher()
          break
        case 'check-updates':
          void checkForAppUpdates().catch(() => {})
          break
        case 'about':
          openAbout()
          break
      }
    })
    return () => offMenuAction?.()
  }, [
    handleNewChat,
    handleNewProject,
    handleExportConversation,
    handleExportMarkdown,
    openSettings,
    toggleSidebar,
    togglePanelFromCorner,
    toggleTaskPanel,
    toggleSideChat,
    openChanges,
    openReview,
    openFiles,
    openBrowser,
    openImages,
    openSwarm,
    toggleTerminal,
    openScheduledTasks,
    openMarketplace,
    handleOpenSessionTree,
    searchConversation,
    handleCompact,
    openShortcuts,
    handleOpenLauncher,
    openAbout
  ])

  // An extension can rename the session window through `setTitle`.
  useEffect(() => {
    document.title = uiTitle ? `${uiTitle} — Pi Desktop` : 'Pi Desktop'
  }, [uiTitle])

  const widgetsAbove = uiWidgets.filter((widget) => widget.placement === 'aboveEditor')
  const widgetsBelow = uiWidgets.filter((widget) => widget.placement === 'belowEditor')

  return (
    <div
      className="app"
      data-sidebar={sidebarOpen ? 'open' : 'collapsed'}
      data-drawer={panelMounted && !panelConcealed ? 'open' : 'closed'}
      data-inspector={inspectorOverlay ? 'overlay' : 'docked'}
      data-empty={showThread ? 'false' : 'true'}
      data-desk={deskPage ?? undefined}
      data-settings-return={settingsReturning || undefined}
      style={
        {
          '--drawer-w': `${drawerWidth}px`,
          '--sidebar-w': `${sidebarWidth}px`,
          '--sidebar-track': sidebarOpen ? `${sidebarWidth}px` : '0px'
        } as React.CSSProperties
      }
    >
      <AppMenuBar
        sidebarOpen={sidebarOpen}
        taskRailOpen={effectiveTaskRailOpen}
        toolsPanelOpen={changesOpen && !panelConcealed}
        settingsOpen={deskPage === 'settings'}
        hasItems={hasItems}
        canCompact={hasItems && status.phase === 'ready' && !isCompacting}
        onToggleSidebar={toggleSidebar}
        onToggleTaskPanel={toggleTaskPanel}
        onToggleToolsPanel={togglePanelFromCorner}
        onNewChat={handleNewChat}
        onNewProject={handleNewProject}
        onExportConversation={handleExportConversation}
        onExportMarkdown={handleExportMarkdown}
        onOpenChanges={openChanges}
        onOpenReview={openReview}
        onOpenCommands={openCommands}
        onOpenFiles={openFiles}
        onOpenBrowser={openBrowser}
        onOpenImages={openImages}
        onOpenSwarm={openSwarm}
        onOpenScheduledTasks={openScheduledTasks}
        onOpenMarketplace={openMarketplace}
        onToggleSideChat={toggleSideChat}
        onToggleTerminal={toggleTerminal}
        onOpenSessionTree={handleOpenSessionTree}
        onSearchConversation={searchConversation}
        onCompact={handleCompact}
        onOpenSettings={openSettings}
        onOpenShortcuts={openShortcuts}
        onOpenLauncher={handleOpenLauncher}
        onOpenAbout={openAbout}
      />

      {/* A crash in one region must not blank the window: each shell region has
          its own boundary, so the rest of the app stays usable and the failure
          is a row with a Retry, not a dead screen. */}
      {/* Settings is the whole window: it carries its own section list in place
          of the sidebar, so the shell's left column and the tools panel are not
          drawn at all while it is up. */}
      {deskPage === 'settings' ? null : (
      <ErrorBoundary scope="Sidebar" inline>
        <Sidebar
          onOpenSettings={openGeneralSettings}
          onOpenPlugins={toggleMarketplace}
          onOpenScheduledTasks={toggleScheduledTasks}
          focusSearchSignal={sidebarSearchSignal}
          width={sidebarWidth}
          open={sidebarOpen}
          onResize={handleSidebarResize}
          onResizeEnd={handleSidebarResizeEnd}
        />
      </ErrorBoundary>
      )}

      <main className="main">
        <div className="titlebar drag-region">
          <div className="titlebar__identity">
            {deskPage ? null : !showThread ? null : subagentSelection ? (
              // One child is open in the stage: the conversation is the index,
              // and its printed name is the way back. The name carries no back
              // arrow — pressing the title returns to the thread.
              <nav className="titlebar__crumbs no-drag" aria-label={t('Conversation')}>
                <button
                  type="button"
                  className="titlebar__crumb-parent"
                  onClick={closeSubagentView}
                  title={t('Back to conversation')}
                  aria-label={t('Back to conversation')}
                >
                  <span className="titlebar__title-text">{title}</span>
                </button>
                {subagentTask ? (
                  <>
                    <ChevronRight size={13} className="titlebar__crumb-sep" aria-hidden="true" />
                    <span
                      className="titlebar__crumb-current"
                      aria-current="page"
                      title={subagentTask.label || subagentTask.task}
                    >
                      <Bot size={14} aria-hidden="true" />
                      <span className="titlebar__title-text">
                        {subagentTask.label || subagentTask.task}
                      </span>
                    </span>
                  </>
                ) : null}
              </nav>
            ) : renaming ? (
              <input
                className="titlebar__rename no-drag"
                value={draft}
                autoFocus
                onFocus={(event) => event.currentTarget.select()}
                aria-label={t('Rename this conversation')}
                onChange={(event) => setDraft(event.target.value)}
                onBlur={handleSaveRename}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    handleSaveRename()
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    setRenaming(false)
                  }
                }}
              />
            ) : canRename ? (
              <button
                type="button"
                className="titlebar__title titlebar__title--editable no-drag"
                onClick={startRename}
                title={`${title} (${t('Click to rename')})`}
                aria-label={`${title} (${t('Click to rename')})`}
              >
                <span className="titlebar__title-text">{title}</span>
              </button>
            ) : (
              <span className="titlebar__title" title={title}>{title}</span>
            )}
            {/* The actions for this conversation sit with its name, not at the
                far end of the bar with the window controls. */}
            {!deskPage && hasItems && (activeSessionOnDisk || menuRunning) ? (
              <Popover
                key={activeSessionKey}
                align="left"
                width={200}
                className="session-actions-menu"
                renderTrigger={({ open, toggle }) => (
                  <button
                    className="icon-btn no-drag"
                    type="button"
                    aria-label={t('More actions')}
                    title={t('More actions')}
                    aria-haspopup="menu"
                    aria-expanded={open}
                    onClick={toggle}
                  >
                    <Ellipsis size={17} strokeWidth={1.6} />
                  </button>
                )}
              >
                {(close) => (
                  <ConversationMenu
                    close={close}
                    onDisk={activeSessionOnDisk}
                    running={menuRunning}
                    stopping={menuStopping}
                    archived={activeArchived}
                    pinned={activePinned}
                    canRename={!subagentSelection}
                    branchDisabledReason={
                      menuRunning || menuStopping
                        ? t('Wait for the current turn to finish before branching')
                        : undefined
                    }
                    onTogglePin={() => {
                      const file = activeSessionFile
                      if (file) void togglePinSession(file)
                    }}
                    onStartRename={startRename}
                    onCopy={copyConversation}
                    onMarkUnread={() => {
                      if (activeSessionFile) markSessionUnread(activeSessionFile)
                    }}
                    onFork={forkConversation}
                    onDuplicate={duplicateConversation}
                    onStop={() => {
                      void stopConversation()
                    }}
                    onToggleArchive={toggleArchiveConversation}
                    onDelete={() => {
                      const file = activeSessionFile
                      if (file) requestDeleteSession(file)
                    }}
                  />
                )}
              </Popover>
            ) : null}
            {/* The project and the branch are not repeated here. SessionBar
                already carries both — with a project menu that can switch and a
                BranchMenu that can act — so a second copy in the header was two
                things to keep in sync and had no room to say what it was. The
                header keeps the conversation's name and the app's actions. */}
          </div>
          <div className="titlebar__actions no-drag">
            {/* The side chat is a page of the tool panel, so the toolbar owns
                its door. A second button up here was a control for a panel
                whose own strip already lists it — and it put a chat action in
                the row that only carries the window's own controls. */}
            {!deskPage && hasItems ? (
              <button
                type="button"
                className="icon-btn titlebar__task"
                data-active={effectiveTaskRailOpen}
                aria-label={effectiveTaskRailOpen ? t('Hide task status') : t('Show task status')}
                title={withChord(
                  effectiveTaskRailOpen ? t('Hide task status') : t('Show task status'),
                  'toggle-task-rail'
                )}
                aria-pressed={effectiveTaskRailOpen}
                onClick={toggleTaskPanel}
              >
                <BookText size={16} strokeWidth={1.6} aria-hidden="true" />
              </button>
            ) : null}
            </div>
        </div>

        {/* Everything below the header shares one container: the drawer
            margin lives here, so this element measures the width the
            conversation actually has to read in. */}
        <div className="main__stage">
          <div
            className="main__body"
            inert={panelMaximized || undefined}
            aria-hidden={panelMaximized || undefined}
          >
          {deskPage ? (
            // A desk page is a place: it can hold the keyboard when the
            // settings view it was opened from is removed. The outline is
            // suppressed in the stylesheet; the focus is for the next Tab.
            <div className="desk-page" tabIndex={-1}>
              <Suspense fallback={<FeatureLoading />}>
                {deskPage === 'marketplace' ? (
                  <Marketplace />
                ) : deskPage === 'scheduled' ? (
                  <ScheduledTasksDialog />
                ) : (
                  <SettingsScreen initialPage={settingsPage} onClose={closeSettings} closeSignal={settingsCloseSignal} />
                )}
              </Suspense>
            </div>
          ) : subagentSelection ? (
            // A child replaces the conversation it belongs to: the transcript
            // is the child's, the rail stays as its index, and the title bar
            // above carries `conversation › child` with the way back.
            <ErrorBoundary scope="Subagent" inline>
              <SubagentStage selection={subagentSelection} onBack={closeSubagentView} />
            </ErrorBoundary>
          ) : (
            <>
              <ErrorBoundary scope="Conversation" inline>
                {!showThread ? <Welcome /> : <Thread />}
              </ErrorBoundary>

              {widgetsAbove.map((widget) => (
                <div className="widget" key={widget.key}>
                  {widget.lines.map((line, index) => (
                    // An extension republishes the whole line list, so a line
                    // keeps its identity across a growing widget by its text; the
                    // index only disambiguates two identical lines.
                    <span key={`${line}-${index}`}>{line}</span>
                  ))}
                </div>
              ))}

              <ErrorBoundary scope="Composer" inline>
                <Composer />
              </ErrorBoundary>

              {widgetsBelow.map((widget) => (
                <div className="widget widget--below" key={widget.key}>
                  {widget.lines.map((line, index) => (
                    <span key={`${line}-${index}`}>{line}</span>
                  ))}
                </div>
              ))}
            </>
          )}
          </div>
          {!deskPage && hasItems ? (
            <aside
              className="task-rail"
              data-open={effectiveTaskRailOpen || undefined}
              aria-hidden={!effectiveTaskRailOpen || panelMaximized || undefined}
              inert={!effectiveTaskRailOpen || panelMaximized || undefined}
              aria-label={t('Task status')}
            >
              <div className="task-rail__body">
                {taskPanelMounted ? (
                  <ErrorBoundary scope="Task status" inline>
                    <TaskPanel
                      onOpenTask={openSubagentTask}
                      onOpenCommand={openTask}
                    />
                  </ErrorBoundary>
                ) : null}
              </div>
            </aside>
          ) : null}
        </div>
      </main>

      {/* Settings owns the whole window, but the panel stays mounted under it.
          The condition here used to unmount the panel for the settings page,
          which tore down everything its live pages hold: TerminalPane's effect
          cleanup kills the PTY, the browser's guest is destroyed, side-chat
          state is thrown away. A desk page already folds the panel (the effect
          above closes it), and a concealed panel keeps its tabs and pages
          alive, so the Settings branch only needs to conceal it — the settings
          screen covers the column it would have drawn. */}
      {panelMounted ? (
        <>
          {inspectorOverlay && !panelConcealed && deskPage !== 'settings' ? (
            <button
              className="inspector-scrim"
              data-closing={panelClosing || undefined}
              tabIndex={-1}
              aria-label={t('Close the inspector')}
              onClick={closeChanges}
            />
          ) : null}
          <ErrorBoundary scope="Tool panel" inline>
          <ToolPanel
            view={panelView}
            onViewChange={handlePanelViewChange}
            onMaximizedChange={setPanelMaximized}
            onViewClosed={(closed) => {
              if (closed === 'side-chat') setSideChatMounted(false)
              if (closed === 'browser') setBrowserMounted(false)
              if (closed === 'files') {
                filesFileRef.current = null
                setInspectorFile(null)
              }
              if (closed === 'terminal') {
                setTerminalMounted(false)
                setTerminalRequests([])
              }
            }}
            concealed={panelConcealed || deskPage === 'settings'}
            className={[inspectorOverlay ? 'tool-panel--overlay' : '', panelClosing ? 'tool-panel--closing' : '']
              .filter(Boolean)
              .join(' ')}
            overlay={inspectorOverlay}
            width={drawerWidth}
            onClose={closeChanges}
            onResize={handlePanelResize}
            onResizeEnd={handlePanelResizeEnd}
            actions={panelView === 'files' ? filesPanelAction : null}
          >
            <Suspense fallback={<FeatureLoading />}>
              {panelView === 'side-chat' || panelView === 'terminal' || panelView === 'browser' ? null : panelView === 'commands' ? (
                <CommandsPanel target={runTaskTarget} onSelect={setRunTaskTarget} />
              ) : panelView === 'context' ? (
                changesOpen && !panelConcealed && !deskPage ? (
                  <SessionContextPanel
                    key={activeSessionFile ?? draftId}
                    onNavigate={() => {
                      if (inspectorOverlay || panelMaximized) closeChanges()
                      if (floatingRail) setNarrowTaskOverride(false)
                    }}
                  />
                ) : null
              ) : panelView === 'images' ? (
                <ImageViewer request={imageRequest} onAddToCanvas={(path) => {
                  setCanvasImage({ workspace: workspace?.path, path })
                  handlePanelViewChange('canvas')
                }} />
              ) : panelView === 'canvas' ? (
                <ImageCanvas
                  key={workspace?.path}
                  workspace={workspace?.path}
                  initialImage={canvasImage && canvasImage.workspace === workspace?.path ? canvasImage.path : null}
                  onSent={() => {
                    if (inspectorOverlay || panelMaximized) closeChanges()
                  }}
                />
              ) : panelView === 'swarm' ? (
                <SwarmPanel />
              ) : panelView === 'files' || panelView === 'changes' || panelView === 'review' ? (
                <InspectorPanel
                  embedded
                  overlay={false}
                  initialTab={inspectorTab}
                  file={inspectorFile}
                  onOpenFile={setInspectorFile}
                  onClose={closeChanges}
                  fileTreeOpen={fileTreeOpen}
                  textSearchOpen={filesTextSearchOpen}
                  onTextSearchOpenChange={setFilesTextSearchOpen}
                />
              ) : null}
            </Suspense>
            {sideChatMounted ? (
              <div
                className="tool-panel__side-chat"
                data-active={panelView === 'side-chat' || undefined}
              >
                <Suspense fallback={<FeatureLoading />}>
                  <SideChatPanel
                    active={sideChatActive}
                    request={sideChatRequest}
                    onClose={closeChanges}
                  />
                </Suspense>
              </div>
            ) : null}
            {browserMounted ? (
              <div
                className="tool-panel__browser"
                data-active={panelView === 'browser' || undefined}
              >
                <Suspense fallback={<FeatureLoading />}>
                  <BrowserView request={browserUrl} />
                </Suspense>
              </div>
            ) : null}
            {terminalMounted ? (
              <div
                className="tool-panel__terminal"
                data-active={panelView === 'terminal' || undefined}
              >
                <Suspense fallback={<FeatureLoading />}>
                  <TerminalPanel
                    embedded
                    request={terminalRequests[0]}
                    onRequestHandled={finishTerminalRequest}
                    onClose={closeChanges}
                  />
                </Suspense>
              </div>
            ) : null}
          </ToolPanel>
          </ErrorBoundary>
        </>
      ) : null}
      {/* One toggle for the side panel, pinned to the corner of the content
          row. It used to live in whichever header was nearest — the main
          title bar while the panel was gone, the panel's own head while it was
          up — so opening and closing moved the icon, and the panel's enter/exit
          animation slid and faded it on the way. As a child of the shell it
          keeps the same pixels in every state and the animation cannot reach
          it; the panel reserves the corner it sits in.

          A desk page owns the whole content row, so the toggle is not drawn
          there: its header already carries its own actions in that corner, and
          a tools-panel button over the plugins or schedule page would be a
          control for a surface that is not on screen. */}
      {deskPage ? null : (
        <div
          className="shell__panel-toggle"
          data-hover-muted={panelToggleHoverMuted || undefined}
          onMouseLeave={() => setPanelToggleHoverMuted(false)}
        >
          <button
            ref={panelToggleRef}
            className="icon-btn shell__panel-toggle__btn"
            type="button"
            data-active={changesOpen}
            aria-label={t(changesOpen ? 'Hide tools panel' : 'Show tools panel')}
            title={withChord(
              t(changesOpen ? 'Hide tools panel' : 'Show tools panel'),
              'toggle-tools-panel'
            )}
            aria-expanded={changesOpen}
            onClick={(event) => {
              if (event.detail > 0) setPanelToggleHoverMuted(true)
              togglePanelFromCorner()
            }}
          >
            <span className="shell__panel-toggle__icon" aria-hidden="true">
              {/* The plain outline is always drawn. The arrow-carrying
                  glyphs are stacked over it and only fade in under the
                  pointer, so the corner stays quiet at rest. */}
              <PanelRight className="shell__panel-toggle__glyph" size={16} strokeWidth={1.7} />
              <PanelRightOpen className="shell__panel-toggle__glyph shell__panel-toggle__glyph--closed" size={16} strokeWidth={1.7} />
              <PanelRightClose className="shell__panel-toggle__glyph shell__panel-toggle__glyph--open" size={16} strokeWidth={1.7} />
            </span>
          </button>
        </div>
      )}
      {shortcutsOpen ? (
        <Suspense fallback={<OverlayLoading />}>
          <ShortcutsDialog onClose={closeShortcuts} />
        </Suspense>
      ) : null}
      {launcherOpen ? (
        <Suspense fallback={<OverlayLoading />}>
          <LauncherDialog shell={launcherShell} onClose={closeLauncher} />
        </Suspense>
      ) : null}
      {sessionTreeOpen ? (
        <Suspense fallback={<OverlayLoading />}>
          <SessionTreeDialog onClose={closeSessionTree} />
        </Suspense>
      ) : null}
      {mcpOpen ? (
        <Suspense fallback={<OverlayLoading />}>
          <McpDialog onClose={closeMcp} />
        </Suspense>
      ) : null}
      {projectDialog?.open ? (
        <Suspense fallback={<OverlayLoading />}>
          <EditProjectDialog
            mode={projectDialog.mode}
            project={projectDialog.project}
            onClose={closeProjectDialog}
          />
        </Suspense>
      ) : null}
      {trustPrompt ? (
        <Suspense fallback={<OverlayLoading />}>
          <ProjectTrustDialog />
        </Suspense>
      ) : null}
      {hasActiveUiRequest || extensionDialogMounted ? (
        <Suspense fallback={null}>
          {/* A docked question rests on the composer, so it is only out of
              reach when the conversation column is covered: a maximized panel,
              or the floating inspector a narrow window opens over it. Those
              keep the question as a modal. */}
          <ExtensionDialog
            dockBlocked={panelMaximized || (inspectorOverlay && changesOpen && !panelConcealed)}
          />
        </Suspense>
      ) : null}
      {/* A folder dragged onto the window becomes a project; the composer has
          its own file drop and never reaches this. */}
      {dropActive ? (
        <div className="drop-open" aria-hidden="true">
          <div className="drop-open__card">
            <FolderOpen size={20} strokeWidth={1.6} aria-hidden="true" />
            <span>{t('Drop a folder to open it as a project')}</span>
          </div>
        </div>
      ) : null}
      <UpdateResultDialog />
      <HoverTip />
      <AppToast />
    </div>
  )
}
