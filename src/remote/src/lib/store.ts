/**
 * The phone's one state container.
 *
 * Views read it and call its actions; nothing else holds app state. The rules
 * that matter:
 *
 * - A conversation's key is `workspaceId/sessionId`, and every map in here is
 *   keyed by it, so switching conversations can never mix two transcripts.
 * - Background runs are *observed*, not streamed: `/api/activity` is the only
 *   source for "that other conversation is still working", which keeps one SSE
 *   connection alive at a time on a battery-powered device.
 * - The total number of cached conversations and the transcript sizes are
 *   bounded, because an offline launch must not depend on an unbounded cache.
 * - A 401 anywhere means the pairing is gone: the app returns to the pairing
 *   screen instead of retrying a dead token.
 */
import { create } from 'zustand'
import {
  THINKING_LEVELS,
  type RemoteActivity,
  type RemoteDialogRequest,
  type RemoteModelOption,
  type RemoteServerInfo,
  type RemoteSession,
  type RemoteWorkspace,
  type ThinkingLevel
} from '@shared/types'
import type { ThreadItem } from '@renderer/lib/thread'
import { api, ApiError, type DialogResponse, type MessageImage, type MessageOptions } from './api'
import { clearAllAttachments } from './attachments'
import { shouldClearSubmittedMessage } from './format'
import { clearListMemory } from './list-memory'
import { deviceName } from './mobile'
import { formatRoute, HOME_ROUTE, parentRoute, parseRoute, routeEquals, type Route } from './route'
import * as storage from './storage'

export type ConnectionPhase = 'idle' | 'connecting' | 'online' | 'reconnecting' | 'offline' | 'unauthorized'
export type SheetKind = null | 'device' | 'install' | 'session-actions' | 'new-chat' | 'model' | 'thinking'
export type ActiveSheet = SheetKind
export type StreamPhase = 'idle' | 'connecting' | 'live' | 'retrying' | 'offline'

export interface SessionModelState {
  model: string | null
  thinkingLevel: ThinkingLevel | null
}

const SELECTED_MODEL_STORAGE_KEY = 'pi-remote.selected-model.v1'
const SELECTED_THINKING_STORAGE_KEY = 'pi-remote.selected-thinking.v1'
const THINKING_LEVEL_SET = new Set<string>(THINKING_LEVELS)

function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && THINKING_LEVEL_SET.has(value)
}

function readSelectedModel(): string | null {
  try {
    if (typeof localStorage === 'undefined') return null
    const raw = localStorage.getItem(SELECTED_MODEL_STORAGE_KEY)?.trim()
    return raw || null
  } catch {
    return null
  }
}

function writeSelectedModel(modelKey: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return
    if (modelKey) localStorage.setItem(SELECTED_MODEL_STORAGE_KEY, modelKey)
    else localStorage.removeItem(SELECTED_MODEL_STORAGE_KEY)
  } catch {
    /* quota or disabled storage simply keeps the selection in memory */
  }
}

function readSelectedThinkingLevel(): ThinkingLevel | 'default' {
  try {
    if (typeof localStorage === 'undefined') return 'default'
    const raw = localStorage.getItem(SELECTED_THINKING_STORAGE_KEY)?.trim()
    return isThinkingLevel(raw) ? raw : 'default'
  } catch {
    return 'default'
  }
}

function writeSelectedThinkingLevel(level: ThinkingLevel | 'default'): void {
  try {
    if (typeof localStorage === 'undefined') return
    if (level === 'default') localStorage.removeItem(SELECTED_THINKING_STORAGE_KEY)
    else localStorage.setItem(SELECTED_THINKING_STORAGE_KEY, level)
  } catch {
    /* quota or disabled storage simply keeps the selection in memory */
  }
}

export interface ConversationState {
  items: ThreadItem[]
  running: boolean
  /** When the live run started, for the status row's clock; 0 when idle. */
  runStartedAt: number
  /**
   * The reader's reload count for this conversation.
   *
   * Nothing the desktop owns: the view and the stream effect watch it so that
   * "reload" tears the socket down and reads `/api/session` again, instead of
   * re-selecting a route that is already on screen (which changed nothing).
   */
  conversationEpoch: number
  /**
   * The prompt the reader just sent, shown at once instead of waiting for the
   * stream to echo it back. Cleared by the echo, a snapshot, or a timeout.
   */
  pendingUser: { text: string; at: number; images?: MessageImage[] } | null
  /**
   * The blocking questions this conversation is waiting on, in the order Pi
   * asked. One conversation can have several open at once (parallel tool
   * approvals); `dialog` is the head the card draws, and answering it shows
   * the next one instead of dropping the queue.
   */
  dialogQueue: RemoteDialogRequest[]
  dialog: RemoteDialogRequest | null
  truncated: boolean
  loading: boolean
  stream: StreamPhase
  unread: boolean
  /** The desktop deleted this conversation; its box has nowhere to send. */
  gone: boolean
  error: string
  sending: boolean
  stopping: boolean
  answeringDialog: boolean
  updatedAt: number
}

export function conversationKey(workspaceId: string, sessionId: string): string {
  return `${workspaceId}/${sessionId}`
}

export function splitConversationKey(key: string): { workspaceId: string; sessionId: string } {
  const index = key.indexOf('/')
  return { workspaceId: key.slice(0, index), sessionId: key.slice(index + 1) }
}

export function sessionTitle(session: Pick<RemoteSession, 'name' | 'preview'>): string {
  return session.name?.trim() || session.preview?.trim() || '新对话'
}

/** An answer that arrived while the reader was somewhere else is unread. */
export function isSessionUnread(session: RemoteSession, seenAt: Record<string, number>, workspaceId: string): boolean {
  const seen = seenAt[conversationKey(workspaceId, session.id)] ?? 0
  return session.updatedAt > seen + 1_000
}

const MAX_CACHED_CONVERSATIONS = 6
const MAX_RECENT_ROWS = 8

/**
 * A failure that says the phone cannot reach the desktop at all.
 *
 * `ApiError.status === 0` is the fetch that never produced an HTTP answer, and
 * a browser that has already been told the network is gone is the same fact
 * from the other side. Anything else — a 500, a body that would not parse — is
 * the server talking, which is a different phase than "offline".
 */
export function isNetworkFailure(cause: unknown): boolean {
  if (cause instanceof ApiError && cause.status === 0) return true
  return typeof navigator !== 'undefined' && navigator.onLine === false
}

function emptyConversation(): ConversationState {
  return {
    items: [],
    running: false,
    runStartedAt: 0,
    conversationEpoch: 0,
    pendingUser: null,
    dialog: null,
    dialogQueue: [],
    truncated: false,
    loading: false,
    stream: 'idle',
    unread: false,
    gone: false,
    error: '',
    sending: false,
    stopping: false,
    answeringDialog: false,
    updatedAt: 0
  }
}

/**
 * Keep the conversations the reader touched last; the rest can be re-read.
 *
 * `keepKey` is the conversation being ensured right now. It is always retained:
 * a fresh conversation has no `updatedAt` yet, so ordering alone would evict
 * the one the reader just opened and every patch for it would no-op.
 */
function trimConversations(
  map: Record<string, ConversationState>,
  keepKey?: string
): Record<string, ConversationState> {
  const keys = Object.keys(map)
  if (keys.length <= MAX_CACHED_CONVERSATIONS) return map
  const budget = keepKey && map[keepKey] ? MAX_CACHED_CONVERSATIONS - 1 : MAX_CACHED_CONVERSATIONS
  const keep = keys
    .filter((key) => key !== keepKey)
    .sort((left, right) => map[right].updatedAt - map[left].updatedAt)
    .slice(0, budget)
  if (keepKey && map[keepKey]) keep.unshift(keepKey)
  const next: Record<string, ConversationState> = {}
  for (const key of keep) next[key] = map[key]
  return next
}

export interface AppStore {
  booted: boolean
  token: string
  serverInfo: RemoteServerInfo | null
  connection: ConnectionPhase
  route: Route
  /** A deep link that arrived before pairing; opened once the token exists. */
  pendingRoute: Route | null
  pairing: boolean
  pairError: string

  workspaces: RemoteWorkspace[]
  workspacesLoading: boolean
  workspacesError: string
  sessions: Record<string, RemoteSession[]>
  /** Projects whose list is only the newest page of `/api/home`. */
  sessionsTruncated: Record<string, boolean>
  sessionsLoading: Record<string, boolean>
  sessionsError: Record<string, string>
  activity: RemoteActivity | null
  activityLoading: boolean
  activityError: string
  /** The `ETag` of the activity answer on screen, so an unchanged poll costs a 304. */
  activityEtag: string
  seenAt: Record<string, number>

  conversations: Record<string, ConversationState>
  drafts: Record<string, string>
  startConversationErrors: Record<string, string>
  /**
   * The project the home composer starts in, remembered across launches.
   *
   * Empty means "no choice yet": the home screen then shows the first project
   * and leaves the preference alone, so a project that disappears later is not
   * overwritten by a guess.
   */
  composeWorkspaceId: string

  models: RemoteModelOption[]
  modelsLoading: boolean
  modelsLoaded: boolean
  defaultModel: string | null
  defaultThinkingLevel: ThinkingLevel | 'default'
  selectedModel: string | null
  selectedThinkingLevel: ThinkingLevel | 'default'
  sessionModels: Record<string, SessionModelState>

  toast: string
  toastTone: 'polite' | 'error'
  sheet: SheetKind
  installHintDismissed: boolean
  canPromptInstall: boolean

  // lifecycle
  boot: () => Promise<void>
  syncRouteFromLocation: () => void
  connectPairing: (secret: string) => Promise<void>
  unpair: () => void
  // navigation
  navigate: (route: Route, options?: { replace?: boolean }) => void
  openProject: (workspaceId: string) => void
  openConversation: (workspaceId: string, sessionId: string) => void
  goBack: () => void
  // data
  loadAccount: () => Promise<void>
  loadStatus: () => Promise<void>
  loadModels: () => Promise<void>
  refreshWorkspaces: () => Promise<void>
  refreshAllSessions: () => Promise<void>
  loadSessions: (workspaceId: string) => Promise<void>
  refreshActivity: () => Promise<void>
  refreshHome: () => Promise<void>
  refreshProject: (workspaceId: string) => Promise<void>
  // model & thinking selection
  setSelectedModel: (modelKey: string | null) => void
  setSelectedThinkingLevel: (level: ThinkingLevel | 'default') => void
  setSessionModelSnapshot: (key: string, info: SessionModelState) => void
  updateSessionModel: (
    workspaceId: string,
    sessionId: string,
    patch: { model?: string | null; thinkingLevel?: ThinkingLevel | 'default' | null }
  ) => Promise<void>
  // conversation
  ensureConversation: (key: string) => void
  patchConversation: (key: string, patch: Partial<ConversationState>) => void
  reloadConversation: (workspaceId: string, sessionId: string) => void
  setConversationItems: (key: string, update: (items: ThreadItem[]) => ThreadItem[]) => void
  markConversationRead: (workspaceId: string, sessionId: string) => void
  setDraft: (key: string, text: string) => void
  setComposeWorkspace: (workspaceId: string) => void
  sendMessage: (
    workspaceId: string,
    sessionId: string,
    text: string,
    images?: MessageImage[]
  ) => Promise<boolean>
  /** The new session id, '' when it was sent but Pi has not written it yet, or null on failure. */
  startConversation: (workspaceId: string, text: string, images?: MessageImage[]) => Promise<string | null>
  stopRun: (workspaceId: string, sessionId: string) => Promise<boolean>
  answerDialog: (workspaceId: string, sessionId: string, dialogId: string, response: DialogResponse) => Promise<void>
  renameSession: (workspaceId: string, sessionId: string, name: string) => Promise<boolean>
  // ui
  showToast: (text: string, tone?: 'polite' | 'error') => void
  clearToast: () => void
  openSheet: (sheet: SheetKind) => void
  dismissInstallHint: () => void
  setCanPromptInstall: (available: boolean) => void
  setConnection: (phase: ConnectionPhase) => void
}

let draftTimer: ReturnType<typeof setTimeout> | undefined
let toastTimer: ReturnType<typeof setTimeout> | undefined

/**
 * The route a cold launch is looking at before `boot()` runs.
 *
 * The token is a synchronous localStorage read, so the first frame can know
 * whether this is the pairing screen or the app. Without it every launch
 * painted "连接到工作电脑" for a beat and then replaced it with the library the
 * reader had open — the app looked like it had forgotten the pairing.
 */
function initialRouteFor(token: string): Route {
  if (!token) return { view: 'pair', secret: '' }
  if (typeof window === 'undefined') return HOME_ROUTE
  const fromHash = parseRoute(window.location.hash)
  if (fromHash.view === 'pair') return HOME_ROUTE
  if (window.location.hash && window.location.hash !== '#/' && window.location.hash !== '#') return fromHash
  return storage.readLastRoute() ?? HOME_ROUTE
}

const initialToken = storage.readToken()
const initialLaunchRoute = initialRouteFor(initialToken)

/** The screen a QR or link named before this phone was paired. */
function pendingRouteFor(token: string): Route | null {
  if (token || typeof window === 'undefined') return null
  const route = parseRoute(window.location.hash)
  return route.view === 'home' || route.view === 'pair' ? null : route
}

const initialPendingRoute = pendingRouteFor(initialToken)

/** Where the current history entry came from, so Back is a pop, not a push. */
interface PhoneHistoryState {
  piFrom?: string
}

const sessionModelRequestSeq = new Map<string, number>()
const sessionModelInFlight = new Map<string, number>()
/** A fresh `#pair=<secret>` scanned while holding a possibly-revoked token. */
let retainedPairSecret = ''
/** Set when initial status/model fetches fail over the network, for automatic recovery. */
let statusNeedsRecovery = false
let modelsNeedsRecovery = false
let statusUnavailable = false

export const useAppStore = create<AppStore>((set, get) => {
  /** Report a failure; a 401 drops the pairing instead of retrying it. */
  const report = (cause: unknown, fallback = '请求失败。'): string => {
    if (cause instanceof ApiError && cause.status === 401) {
      get().unpair()
      return '配对已失效，请重新连接。'
    }
    return cause instanceof Error && cause.message ? cause.message : fallback
  }

  const patchSessionList = (workspaceId: string, update: (list: RemoteSession[]) => RemoteSession[]): void => {
    const current = get().sessions[workspaceId]
    if (!current) return
    set((state) => ({ sessions: { ...state.sessions, [workspaceId]: update(current) } }))
  }

  const isViewingConversation = (workspaceId: string, sessionId: string): boolean => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return false
    const route = get().route
    return (
      route.view === 'conversation' &&
      route.workspaceId === workspaceId &&
      route.sessionId === sessionId
    )
  }

  /**
   * First sight of a conversation is not "unread".
   *
   * The desktop's `updatedAt` is when the session file last changed, which on a
   * phone that has never seen it is every row — a column of dots that mean
   * nothing. So the first observation of a conversation records what was seen,
   * and only a later change to it leaves the mark. When the reader is actively
   * viewing a conversation on screen, fresh session timestamps advance its seen
   * mark so a turn watched live never flips unread after the refresh lands.
   */
  const seedSeen = (rows: { workspaceId: string; sessionId: string; updatedAt: number }[]): void => {
    if (rows.length === 0) return
    const seenAt = { ...get().seenAt }
    let changed = false
    for (const row of rows) {
      const key = conversationKey(row.workspaceId, row.sessionId)
      const current = seenAt[key]
      if (current === undefined) {
        seenAt[key] = row.updatedAt
        changed = true
      } else if (isViewingConversation(row.workspaceId, row.sessionId) && row.updatedAt > current) {
        seenAt[key] = row.updatedAt
        changed = true
      }
    }
    if (!changed) return
    set({ seenAt })
    storage.saveSeen(seenAt)
  }

  const recoverMetadataIfNeeded = (): void => {
    const state = get()
    if (!state.token) return
    if (statusNeedsRecovery) void state.loadStatus()
    if (modelsNeedsRecovery && !state.modelsLoading) void state.loadModels()
  }

  /**
   * Ask for the home listing again when its failure left the screen empty.
   *
   * A successful activity poll proves the connection works, and the shell's
   * `online` handler reaches the project list through that poll, so a launch
   * that happened before Wi-Fi returned recovers on its own. It is the same
   * read the home screen's Retry runs — projects, conversations and activity in
   * one answer — so the error describes a list that is actually loaded again.
   * The flag is what keeps an older desktop, whose `/api/home` 404 falls back
   * into this very poll, to one attempt at a time instead of a loop.
   */
  let recoveringHome = false
  const recoverHomeIfEmpty = (): void => {
    if (recoveringHome) return
    const state = get()
    if (!state.token || state.workspaces.length > 0 || !state.workspacesError || state.workspacesLoading) return
    recoveringHome = true
    void state
      .refreshHome()
      .catch(() => {
        // `refreshHome` reports its own failures into the store; the flag only
        // has to come back down so the next poll can try again.
      })
      .finally(() => {
        recoveringHome = false
      })
  }

  return {
    booted: false,
    token: initialToken,
    serverInfo: null,
    connection: 'idle',
    route: initialLaunchRoute,
    pendingRoute: initialPendingRoute,
    pairing: false,
    pairError: '',

    workspaces: [],
    workspacesLoading: false,
    workspacesError: '',
    sessionsTruncated: {},
    sessions: {},
    sessionsLoading: {},
    sessionsError: {},
    activity: null,
    activityLoading: false,
    activityError: '',
    activityEtag: '',
    seenAt: {},

    conversations: {},
    drafts: {},
    startConversationErrors: {},
    composeWorkspaceId: storage.readComposeWorkspace(),

    models: [],
    modelsLoading: false,
    modelsLoaded: false,
    defaultModel: null,
    defaultThinkingLevel: 'default',
    selectedModel: readSelectedModel(),
    selectedThinkingLevel: readSelectedThinkingLevel(),
    sessionModels: {},

    toast: '',
    toastTone: 'polite',
    sheet: null,
    installHintDismissed: storage.readInstallHintDismissed(),
    canPromptInstall: false,

    async boot() {
      if (get().booted) return
      set({ booted: true })
      const drafts = storage.loadDrafts()
      const seenAt = storage.loadSeen()
      const token = storage.readToken()
      const fromHash = parseRoute(window.location.hash)
      const launchRoute = window.location.hash && window.location.hash !== '#/' && fromHash.view !== 'pair'
        ? fromHash
        : storage.readLastRoute() ?? HOME_ROUTE
      if (!token) {
        set({
          drafts,
          seenAt,
          token: '',
          connection: 'idle',
          route: fromHash.view === 'pair' ? fromHash : { view: 'pair', secret: '' },
          // A link into a conversation survives the pairing screen: it is
          // opened once the scan produces a token, not discarded by the detour.
          pendingRoute: fromHash.view === 'home' || fromHash.view === 'pair' ? null : fromHash
        })
        return
      }
      // Scanning a QR while already paired strips the secret from the URL, but
      // retains it in memory until `loadAccount()` confirms the existing token
      // is still valid; if the desktop revoked it, 401 automatically re-pairs.
      if (fromHash.view === 'pair' && fromHash.secret) {
        retainedPairSecret = fromHash.secret
      }
      const startRoute = fromHash.view === 'pair' ? HOME_ROUTE : launchRoute
      // Paint the library this phone saw last before asking for it. A launch
      // in a lift then opens on the reader's projects and conversations
      // instead of an empty "no projects" screen; the request replaces it the
      // moment it answers.
      const cachedHome = storage.readCachedHome()
      set({
        drafts,
        seenAt,
        token,
        connection: 'connecting',
        route: startRoute,
        ...(cachedHome
          ? {
              workspaces: cachedHome.workspaces,
              sessions: cachedHome.sessions,
              activity: cachedHome.activity,
              workspacesLoading: cachedHome.workspaces.length > 0
            }
          : {})
      })
      get().navigate(startRoute, { replace: true })
      await get().loadAccount()
      if (get().token && (startRoute.view === 'project' || startRoute.view === 'conversation')) {
        await get().loadSessions(startRoute.workspaceId)
      }
    },

    syncRouteFromLocation() {
      const route = parseRoute(window.location.hash)
      if (route.view === 'pair') {
        if (get().token) {
          if (route.secret) retainedPairSecret = route.secret
          get().navigate(HOME_ROUTE, { replace: true })
          if (route.secret) void get().loadAccount()
          return
        }
        set({ route, sheet: null })
        return
      }
      if (routeEquals(route, get().route)) {
        if (get().sheet !== null) set({ sheet: null })
        return
      }
      set({ route, sheet: null })
      if (route.view === 'project') void get().loadSessions(route.workspaceId)
      if (route.view === 'conversation') {
        void get().loadSessions(route.workspaceId)
        get().markConversationRead(route.workspaceId, route.sessionId)
      }
      storage.writeLastRoute(route)
    },

    async connectPairing(secret) {
      if (!secret || get().pairing) return
      set({ pairing: true, pairError: '', connection: 'connecting' })
      try {
        const name = storage.readDeviceName() || deviceName()
        const result = await api.pair(secret, name)
        storage.writeToken(result.accessToken)
        storage.writeDeviceName(name)
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
        const target = get().pendingRoute ?? HOME_ROUTE
        set({ token: result.accessToken, pairing: false, pairError: '', pendingRoute: null, route: HOME_ROUTE })
        get().navigate(target, { replace: true })
        await get().loadAccount()
        if (target.view === 'project' || target.view === 'conversation') {
          await get().loadSessions(target.workspaceId)
        } else if (get().route.view === 'home') await get().refreshHome()
        get().showToast('已连接到 Pi Desktop')
      } catch (cause) {
        set({ pairing: false, pairError: cause instanceof Error ? cause.message : '配对失败。' })
      } finally {
        set({ pairing: false })
      }
    },

    unpair() {
      if (draftTimer) {
        clearTimeout(draftTimer)
        draftTimer = undefined
      }
      if (toastTimer) {
        clearTimeout(toastTimer)
        toastTimer = undefined
      }
      clearAllAttachments()
      clearListMemory()
      storage.clearLocalData()
      writeSelectedModel(null)
      writeSelectedThinkingLevel('default')
      retainedPairSecret = ''
      statusNeedsRecovery = false
      modelsNeedsRecovery = false
      statusUnavailable = false
      set({
        token: '',
        serverInfo: null,
        connection: 'idle',
        route: { view: 'pair', secret: '' },
        pendingRoute: null,
        pairError: '',
        pairing: false,
        workspaces: [],
        sessions: {},
        sessionsTruncated: {},
        sessionsLoading: {},
        sessionsError: {},
        workspacesError: '',
        workspacesLoading: false,
        activity: null,
        activityError: '',
        activityLoading: false,
        activityEtag: '',
        seenAt: {},
        conversations: {},
        drafts: {},
        startConversationErrors: {},
        composeWorkspaceId: '',
        models: [],
        modelsLoading: false,
        modelsLoaded: false,
        defaultModel: null,
        defaultThinkingLevel: 'default',
        selectedModel: null,
        selectedThinkingLevel: 'default',
        sessionModels: {},
        sheet: null,
        toast: '',
        toastTone: 'polite'
      })
      sessionModelRequestSeq.clear()
      sessionModelInFlight.clear()
      try {
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
      } catch {
        /* an about:blank history is not worth failing a sign-out over */
      }
    },

    navigate(route, options = {}) {
      // The pairing screen is where an unpaired app lives; with a token, a hash
      // that names it is a stale link and home is the honest answer.
      const next = route.view === 'pair' && get().token ? HOME_ROUTE : route
      const hash = formatRoute(next)
      if (window.location.hash !== hash) {
        // A pushed entry remembers the screen it came from. `location.hash =`
        // pushed without that memory, so Back recomputed a parent from the
        // route's shape and a conversation opened from Home went to a Project
        // page the reader had never seen. A replacement has no pushed parent
        // behind it, so it clears `state` instead of stamping a fake `piFrom`.
        if (options.replace) {
          window.history.replaceState(null, '', hash)
        } else {
          const state: PhoneHistoryState = { piFrom: formatRoute(get().route) }
          window.history.pushState(state, '', hash)
        }
      }
      set({ route: next, sheet: null, pairError: '' })
      storage.writeLastRoute(next)
      if (next.view === 'project') void get().loadSessions(next.workspaceId)
      if (next.view === 'conversation') {
        void get().loadSessions(next.workspaceId)
        get().markConversationRead(next.workspaceId, next.sessionId)
      }
    },

    openProject(workspaceId) {
      get().navigate({ view: 'project', workspaceId })
    },

    openConversation(workspaceId, sessionId) {
      get().navigate({ view: 'conversation', workspaceId, sessionId })
    },

    goBack() {
      const route = get().route
      const parent = parentRoute(route)
      if (!parent) return
      // A screen the reader actually opened is where back goes — Home for a
      // conversation opened from Home, the project for one opened from its
      // project — and popping the entry consumes it instead of stacking
      // Home → conversation → project → conversation in the browser history.
      const state = (typeof window !== 'undefined' ? window.history.state : null) as PhoneHistoryState | null
      const previous = state?.piFrom ? parseRoute(state.piFrom) : null
      if (
        previous &&
        previous.view !== 'pair' &&
        formatRoute(previous) !== formatRoute(route)
      ) {
        window.history.back()
        return
      }
      // A deep link or a restored last route has no previous screen: replace
      // this entry with the parent so Back never leaves the app on a dead URL.
      get().navigate(parent, { replace: true })
    },

    async loadAccount() {
      const token = get().token
      if (!token) return
      const candidateSecret = retainedPairSecret
      set({ workspacesLoading: true, workspacesError: '' })
      // The home answer carries the projects, their conversations and what is
      // moving, from one listing per project: the first connection of the session
      // otherwise paid a round trip per project and every project was listed twice
      // (once for its conversations, once for the activity). An older desktop has
      // no such route; the 404 falls back to the road this screen used to take.
      const [info, home] = await Promise.allSettled([api.status(token), api.home(token)])
      if (get().token !== token) return
      if (info.status === 'fulfilled') {
        statusNeedsRecovery = false
        statusUnavailable = false
        set({ serverInfo: info.value })
      } else if (info.reason instanceof ApiError && info.reason.status === 404) {
        statusNeedsRecovery = false
        statusUnavailable = true
      } else if (!(info.reason instanceof ApiError && info.reason.status === 401)) {
        statusNeedsRecovery = true
      }
      if (home.status === 'fulfilled') {
        if (retainedPairSecret === candidateSecret) retainedPairSecret = ''
        const value = home.value
        const truncated = value.sessionsTruncated ?? {}
        set({
          workspaces: value.workspaces,
          sessions: value.sessions,
          sessionsTruncated: truncated,
          sessionsLoading: {},
          sessionsError: {},
          activity: value.activity,
          activityEtag: '',
          activityLoading: false,
          activityError: '',
          workspacesError: '',
          workspacesLoading: false,
          connection: 'online'
        })
        storage.saveHome(value)
        // Every conversation the home screen can draw is seeded, not only the
        // running ones: first sight of a library is not a column of unread
        // dots. (A server restart moves every `updatedAt`, which is exactly
        // when this matters.)
        seedSeen([
          ...Object.entries(value.sessions).flatMap(([workspaceId, rows]) =>
            rows.map((row) => ({ workspaceId, sessionId: row.id, updatedAt: row.updatedAt }))
          ),
          ...value.activity.runs.map((run) => ({
            workspaceId: run.workspaceId,
            sessionId: run.sessionId,
            updatedAt: run.updatedAt
          }))
        ])
      } else if ((home.reason as { status?: number }).status === 404) {
        const list = await Promise.allSettled([api.workspaces(token)])
        if (get().token !== token) return
        if (list[0]!.status === 'fulfilled') {
          if (retainedPairSecret === candidateSecret) retainedPairSecret = ''
          set({
            workspaces: list[0]!.value.workspaces,
            workspacesError: '',
            workspacesLoading: false,
            connection: 'online'
          })
          void get().refreshActivity()
          void get().refreshAllSessions()
        } else {
          const message = report(list[0]!.reason, '无法加载项目。')
          set({
            workspacesLoading: false,
            workspacesError: get().token ? message : '',
            connection: get().token ? (get().connection === 'connecting' ? 'offline' : get().connection) : 'unauthorized'
          })
        }
      } else {
        const message = report(home.reason, '无法加载项目。')
        set({
          workspacesLoading: false,
          workspacesError: get().token ? message : '',
          connection: get().token ? (get().connection === 'connecting' ? 'offline' : get().connection) : 'unauthorized'
        })
      }
      if (get().token === token && info.status === 'rejected' && info.reason instanceof ApiError && info.reason.status === 401) {
        get().unpair()
      }
      if (!get().token && candidateSecret) {
        set({ route: { view: 'pair', secret: candidateSecret } })
        await get().connectPairing(candidateSecret)
        return
      }
      if (info.status === 'rejected' && home.status === 'fulfilled') {
        // `/api/status` is the newer endpoint; an older desktop answers 404 but
        // the rest of the app still works, so only remember that we lack it.
        set({ serverInfo: null })
      }
      if (get().token === token) void get().loadModels()
    },

    async loadStatus() {
      const token = get().token
      if (!token) return
      try {
        const info = await api.status(token)
        if (get().token !== token) return
        statusNeedsRecovery = false
        statusUnavailable = false
        set({ serverInfo: info })
      } catch (cause) {
        if (get().token !== token) return
        if (cause instanceof ApiError && cause.status === 401) {
          get().unpair()
          return
        }
        if (cause instanceof ApiError && cause.status === 404) {
          statusNeedsRecovery = false
          statusUnavailable = true
          set({ serverInfo: null })
          return
        }
        statusNeedsRecovery = true
      }
    },

    async loadModels() {
      const token = get().token
      if (!token) return
      set({ modelsLoading: true })
      try {
        const result = await api.models(token)
        if (get().token !== token) return
        modelsNeedsRecovery = false
        const models = Array.isArray(result.models) ? result.models : []
        const defaultModel = typeof result.defaultModel === 'string' && result.defaultModel.trim()
          ? result.defaultModel.trim()
          : null
        const defaultThinkingLevel: ThinkingLevel | 'default' = isThinkingLevel(result.defaultThinkingLevel)
          ? result.defaultThinkingLevel
          : 'default'
        const currentSelected = get().selectedModel
        const nextSelected =
          currentSelected && models.some((item) => item.key === currentSelected)
            ? currentSelected
            : null
        if (nextSelected !== currentSelected) writeSelectedModel(nextSelected)
        set({
          models,
          defaultModel,
          defaultThinkingLevel,
          selectedModel: nextSelected,
          modelsLoading: false,
          modelsLoaded: true
        })
      } catch (cause) {
        if (get().token !== token) return
        if (cause instanceof ApiError && cause.status === 401) {
          get().unpair()
          return
        }
        if (cause instanceof ApiError && cause.status === 404) {
          // An older desktop has no `/api/models`: leave models empty cleanly
          // without raising an error banner.
          modelsNeedsRecovery = false
          set({ modelsLoading: false, modelsLoaded: true })
          return
        }
        modelsNeedsRecovery = true
        set({ modelsLoading: false })
      }
    },

    setSelectedModel(modelKey) {
      const next = modelKey?.trim() || null
      writeSelectedModel(next)
      set({ selectedModel: next })
    },

    setSelectedThinkingLevel(level) {
      const next: ThinkingLevel | 'default' = level === 'default' || !isThinkingLevel(level) ? 'default' : level
      writeSelectedThinkingLevel(next)
      set({ selectedThinkingLevel: next })
    },

    setSessionModelSnapshot(key, info) {
      if (sessionModelInFlight.has(key)) return
      set((state) => ({
        sessionModels: {
          ...state.sessionModels,
          [key]: {
            model: info.model ?? null,
            thinkingLevel: info.thinkingLevel && isThinkingLevel(info.thinkingLevel) ? info.thinkingLevel : null
          }
        }
      }))
    },

    async updateSessionModel(workspaceId, sessionId, patch) {
      const token = get().token
      if (!token) return
      const hasModel = 'model' in patch && patch.model !== undefined
      const hasThinking = 'thinkingLevel' in patch && patch.thinkingLevel !== undefined
      if (!hasModel && !hasThinking) return
      const apiModel = hasModel ? (patch.model?.trim() || null) : undefined
      const apiThinking: ThinkingLevel | null | undefined = hasThinking
        ? (patch.thinkingLevel === 'default' || patch.thinkingLevel === null || !isThinkingLevel(patch.thinkingLevel)
            ? null
            : patch.thinkingLevel)
        : undefined
      const key = conversationKey(workspaceId, sessionId)
      const seq = (sessionModelRequestSeq.get(key) ?? 0) + 1
      sessionModelRequestSeq.set(key, seq)
      sessionModelInFlight.set(key, seq)
      const previous = get().sessionModels[key]
      const base = previous ?? { model: null, thinkingLevel: null }
      const defaultThinking = get().defaultThinkingLevel
      const optimistic: SessionModelState = {
        model: hasModel ? (apiModel ?? get().defaultModel ?? null) : base.model,
        thinkingLevel: hasThinking
          ? (apiThinking ?? (defaultThinking !== 'default' ? defaultThinking : null))
          : base.thinkingLevel
      }
      set((state) => ({
        sessionModels: { ...state.sessionModels, [key]: optimistic }
      }))
      try {
        const result = await api.setSessionModel(token, workspaceId, sessionId, {
          ...(hasModel ? { model: apiModel } : {}),
          ...(hasThinking ? { thinkingLevel: apiThinking } : {})
        })
        if (sessionModelInFlight.get(key) === seq) sessionModelInFlight.delete(key)
        if (get().token !== token || sessionModelRequestSeq.get(key) !== seq) return
        const resolvedModel = typeof result.model === 'string' && result.model.trim() ? result.model.trim() : null
        const resolvedThinking = isThinkingLevel(result.thinkingLevel) ? result.thinkingLevel : null
        set((state) => ({
          sessionModels: {
            ...state.sessionModels,
            [key]: { model: resolvedModel, thinkingLevel: resolvedThinking }
          }
        }))
        if (resolvedModel) {
          patchSessionList(workspaceId, (list) =>
            list.map((session) => (session.id === sessionId ? { ...session, model: resolvedModel } : session))
          )
        }
      } catch (cause) {
        if (sessionModelInFlight.get(key) === seq) sessionModelInFlight.delete(key)
        if (get().token !== token) return
        if (sessionModelRequestSeq.get(key) === seq) {
          const errorData = cause instanceof ApiError ? cause.data : undefined
          if (errorData && ('model' in errorData || 'thinkingLevel' in errorData)) {
            const actualModel =
              typeof errorData.model === 'string' && errorData.model.trim() ? errorData.model.trim() : null
            const actualThinking = isThinkingLevel(errorData.thinkingLevel) ? errorData.thinkingLevel : null
            set((state) => ({
              sessionModels: {
                ...state.sessionModels,
                [key]: { model: actualModel, thinkingLevel: actualThinking }
              }
            }))
            if (actualModel) {
              patchSessionList(workspaceId, (list) =>
                list.map((session) => (session.id === sessionId ? { ...session, model: actualModel } : session))
              )
            }
          } else {
            set((state) => {
              const next = { ...state.sessionModels }
              if (previous) next[key] = previous
              else delete next[key]
              return { sessionModels: next }
            })
          }
        }
        const message = report(cause, '无法切换模型设置。')
        get().showToast(message, 'error')
        throw new Error(message, { cause })
      }
    },

    async refreshWorkspaces() {
      const token = get().token
      if (!token) return
      set({ workspacesLoading: true, workspacesError: '' })
      try {
        const result = await api.workspaces(token)
        if (get().token !== token) return
        set({ workspaces: result.workspaces, workspacesLoading: false, workspacesError: '', connection: 'online' })
      } catch (cause) {
        if (get().token !== token) return
        set({ workspacesLoading: false, workspacesError: report(cause, '无法加载项目。') })
      }
    },

    /** Sessions of every registered project, for the combined home list. */
    async refreshAllSessions() {
      const token = get().token
      const workspaces = get().workspaces
      await Promise.all(workspaces.map((workspace) => get().loadSessions(workspace.id)))
      if (get().token !== token) return
    },

    async loadSessions(workspaceId) {
      const token = get().token
      if (!token) return
      set((state) => ({
        sessionsLoading: { ...state.sessionsLoading, [workspaceId]: true },
        sessionsError: { ...state.sessionsError, [workspaceId]: '' }
      }))
      try {
        const result = await api.sessions(token, workspaceId)
        if (get().token !== token) return
        set((state) => {
          const sessionsTruncated = { ...state.sessionsTruncated }
          delete sessionsTruncated[workspaceId]
          return {
            sessions: { ...state.sessions, [workspaceId]: result.sessions },
            sessionsTruncated,
            sessionsLoading: { ...state.sessionsLoading, [workspaceId]: false },
            sessionsError: { ...state.sessionsError, [workspaceId]: '' }
          }
        })
        seedSeen(
          result.sessions.map((session) => ({
            workspaceId,
            sessionId: session.id,
            updatedAt: session.updatedAt
          }))
        )
      } catch (cause) {
        if (get().token !== token) return
        set((state) => ({
          sessionsLoading: { ...state.sessionsLoading, [workspaceId]: false },
          sessionsError: { ...state.sessionsError, [workspaceId]: report(cause, '无法加载对话列表。') }
        }))
      }
    },

    async refreshActivity() {
      const token = get().token
      if (!token) return
      set({ activityLoading: true })
      try {
        // The desktop answers 304 when nothing it reports has changed: the poll then
        // keeps the answer on screen instead of parsing the same body every 8 s.
        const answer = await api.activity(token, get().activityEtag)
        if (get().token !== token) return
        if (answer.notModified) {
          set({ activityLoading: false, activityError: '', connection: 'online' })
        } else {
          const activity = answer.value
          const previous = get().activity
          set({
            activity,
            activityEtag: answer.etag,
            activityLoading: false,
            activityError: '',
            connection: 'online'
          })
          seedSeen(activity.runs.map((run) => ({ workspaceId: run.workspaceId, sessionId: run.sessionId, updatedAt: run.updatedAt })))
          // A run that began or ended on the desktop changes the rows beneath
          // this band: a new conversation must appear, and a finished one's
          // preview, time and order are stale. Re-read only those projects.
          if (previous) {
            const before = new Set(previous.runs.map((run) => `${run.workspaceId}/${run.sessionId}`))
            const after = new Set(activity.runs.map((run) => `${run.workspaceId}/${run.sessionId}`))
            const stale = new Set<string>()
            for (const run of previous.runs) {
              if (!after.has(`${run.workspaceId}/${run.sessionId}`)) stale.add(run.workspaceId)
            }
            for (const run of activity.runs) {
              if (!before.has(`${run.workspaceId}/${run.sessionId}`)) stale.add(run.workspaceId)
            }
            for (const workspaceId of stale) void get().loadSessions(workspaceId)
          }
        }
        // This answer proves the connection, not the project listing: it carries
        // runs, never `workspaces`. It used to clear `workspacesError` anyway, so
        // a phone that launched before Wi-Fi returned — the home read failed and
        // left no rows — painted "no projects yet" over the runs this answer had
        // just reported, with its Retry control gone. A listing that never
        // loaded is read again instead; one that did load (rows on screen) keeps
        // its error until a project read of its own succeeds.
        recoverHomeIfEmpty()
        recoverMetadataIfNeeded()
      } catch (cause) {
        if (get().token !== token) return
        const message = report(cause, '无法读取运行状态。')
        const offline = get().token !== '' && isNetworkFailure(cause)
        set({
          activityLoading: false,
          activityError: get().token ? message : '',
          ...(offline ? { connection: 'offline' as const } : {})
        })
      }
    },

    async refreshHome() {
      const token = get().token
      if (!token) {
        await get().refreshWorkspaces()
        return
      }
      set({ workspacesLoading: true, workspacesError: '' })
      try {
        // One answer, one round trip, and the desktop lists each project once: it
        // used to be three endpoints and every project walked twice.
        const home = await api.home(token)
        if (get().token !== token) return
        // A refresh is a fresh answer, page or not. The drawer re-reads a
        // truncated project when its group is open, so a full list that shrank
        // (conversations deleted or archived on the desktop) comes back shrunk
        // instead of being kept because it was longer.
        const truncated = home.sessionsTruncated ?? {}
        set({
          workspaces: home.workspaces,
          sessions: home.sessions,
          sessionsTruncated: truncated,
          sessionsLoading: {},
          sessionsError: {},
          activity: home.activity,
          activityEtag: '',
          activityLoading: false,
          activityError: '',
          workspacesLoading: false,
          workspacesError: '',
          connection: 'online'
        })
        storage.saveHome(home)
        seedSeen([
          ...Object.entries(home.sessions).flatMap(([workspaceId, rows]) =>
            rows.map((row) => ({ workspaceId, sessionId: row.id, updatedAt: row.updatedAt }))
          ),
          ...home.activity.runs.map((run) => ({
            workspaceId: run.workspaceId,
            sessionId: run.sessionId,
            updatedAt: run.updatedAt
          }))
        ])
        if (!get().serverInfo && !statusUnavailable) void get().loadStatus()
        if (!get().modelsLoaded && !get().modelsLoading) void get().loadModels()
        return
      } catch (cause) {
        if (get().token !== token) return
        if ((cause as { status?: number }).status !== 404) {
          const message = report(cause, '无法加载项目。')
          const offline = get().token !== '' && isNetworkFailure(cause)
          set({
            workspacesLoading: false,
            workspacesError: get().token ? message : '',
            ...(offline ? { connection: 'offline' as const } : {})
          })
          return
        }
      }
      // An older desktop answers 404 for the route: ask the three the slow way.
      await get().refreshWorkspaces()
      if (get().token !== token) return
      if (!get().serverInfo && !statusUnavailable) void get().loadStatus()
      if (!get().modelsLoaded && !get().modelsLoading) void get().loadModels()
      await get().refreshAllSessions()
      await get().refreshActivity()
    },

    async refreshProject(workspaceId) {
      await Promise.all([get().loadSessions(workspaceId), get().refreshActivity()])
    },

    ensureConversation(key) {
      const existing = get().conversations[key]
      if (existing) return
      const cached = storage.loadCachedTranscript(key)
      const conversation = emptyConversation()
      if (cached) {
        conversation.items = cached
        conversation.loading = true
      }
      set((state) => ({
        conversations: trimConversations({ ...state.conversations, [key]: conversation }, key)
      }))
    },

    patchConversation(key, patch) {
      const current = get().conversations[key]
      if (!current) return
      set((state) => ({
        conversations: { ...state.conversations, [key]: { ...current, ...patch } }
      }))
    },

    /**
     * Read this conversation from the desktop again.
     *
     * The stream effect and the transcript watch `conversationEpoch`, so moving
     * it is what actually reloads: the SSE is torn down and reopened,
     * `/api/session` is read again, and the transcript re-renders from that
     * answer. Re-opening the same route used to be the reload, and it changed
     * nothing at all. The rows stay on screen while the read runs; a failed
     * answer left behind (a deleted conversation, a dropped stream) is cleared
     * so the read can speak for itself.
     */
    reloadConversation(workspaceId, sessionId) {
      const key = conversationKey(workspaceId, sessionId)
      if (!get().conversations[key]) get().ensureConversation(key)
      const current = get().conversations[key]
      if (!current) return
      set((state) => ({
        conversations: {
          ...state.conversations,
          [key]: {
            ...current,
            conversationEpoch: current.conversationEpoch + 1,
            loading: true,
            gone: false,
            error: ''
          }
        }
      }))
    },

    setConversationItems(key, update) {
      const current = get().conversations[key]
      if (!current) return
      const items = update(current.items)
      if (items === current.items) return
      set((state) => ({
        conversations: {
          ...state.conversations,
          [key]: { ...current, items, updatedAt: Date.now() }
        }
      }))
      storage.cacheTranscript(key, items)
    },

    markConversationRead(workspaceId, sessionId) {
      const key = conversationKey(workspaceId, sessionId)
      const conversation = get().conversations[key]
      if (conversation?.unread) {
        set((state) => ({
          conversations: { ...state.conversations, [key]: { ...conversation, unread: false } }
        }))
      }
      // The mark must be on the same clock as the row it silences:
      // `session.updatedAt` is the desktop's file mtime, and a phone whose
      // clock runs a little slow would otherwise mark every answer unread.
      const row = get().sessions[workspaceId]?.find((session) => session.id === sessionId)
      const previous = get().seenAt[key] ?? 0
      const target = Math.max(previous, row?.updatedAt ?? Date.now())
      if (target === previous && get().seenAt[key] !== undefined) return
      const seenAt = { ...get().seenAt, [key]: target }
      set({ seenAt })
      storage.saveSeen(seenAt)
    },

    setComposeWorkspace(workspaceId) {
      storage.writeComposeWorkspace(workspaceId)
      set({ composeWorkspaceId: workspaceId })
    },

    setDraft(key, text) {
      // Re-insert on every edit: the saved record keeps recency by key order,
      // and assigning an existing key leaves it where it was created.
      const drafts: Record<string, string> = { ...get().drafts }
      delete drafts[key]
      if (text) drafts[key] = text
      if (key.startsWith('new/')) {
        const workspaceId = key.slice('new/'.length)
        if (get().startConversationErrors[workspaceId]) {
          const nextErrors = { ...get().startConversationErrors }
          delete nextErrors[workspaceId]
          set({ drafts, startConversationErrors: nextErrors })
        } else {
          set({ drafts })
        }
      } else {
        set({ drafts })
      }
      if (draftTimer) clearTimeout(draftTimer)
      draftTimer = setTimeout(() => {
        draftTimer = undefined
        storage.saveDrafts(useAppStore.getState().drafts)
      }, 300)
    },

    async sendMessage(workspaceId, sessionId, text, images = []) {
      const token = get().token
      const trimmed = text.trim()
      if (!token || !trimmed) return false
      const key = conversationKey(workspaceId, sessionId)
      get().ensureConversation(key)
      if (get().conversations[key]?.gone) return false
      // The bubble is painted before the request: on a LAN the round trip is
      // short, but a reader who pressed send should see their words at once.
      const at = Date.now()
      get().patchConversation(key, {
        sending: true,
        error: '',
        pendingUser: { text: trimmed, at, ...(images.length ? { images } : {}) }
      })
      // A stream that never echoes (a stopped Pi, a lost connection) must not
      // leave a ghost bubble in the transcript for the rest of the session.
      const timer = setTimeout(() => {
        const current = get().conversations[key]?.pendingUser
        if (current?.at === at) get().patchConversation(key, { pendingUser: null })
      }, 20_000)
      ;(timer as unknown as { unref?: () => void }).unref?.()
      let ok = false
      try {
        // Model and thinking changes on an existing conversation go through
        // POST /api/session/model explicitly; omit them here so a cached phone
        // snapshot never silently reverts a change made on the desktop.
        await api.message(token, workspaceId, sessionId, trimmed, images)
        const draft = get().drafts[key] ?? ''
        if (shouldClearSubmittedMessage(draft, text, trimmed)) get().setDraft(key, '')
        ok = true
      } catch (cause) {
        const message = report(cause, '无法发送消息。')
        get().patchConversation(key, { error: message, pendingUser: null })
      } finally {
        get().patchConversation(key, { sending: false })
      }
      return ok
    },

    async startConversation(workspaceId, text, images = []) {
      const token = get().token
      const trimmed = text.trim()
      if (!token || !trimmed) return null
      const draftKey = `new/${workspaceId}`
      if (get().startConversationErrors[workspaceId]) {
        const nextErrors = { ...get().startConversationErrors }
        delete nextErrors[workspaceId]
        set({ startConversationErrors: nextErrors })
      }
      try {
        const activeModel = get().selectedModel ?? undefined
        const selectedThinking = get().selectedThinkingLevel
        const activeThinking: ThinkingLevel | undefined =
          selectedThinking !== 'default' ? selectedThinking : undefined
        const modelInfo = activeModel ? get().models.find((item) => item.key === activeModel) : undefined
        const sendThinking =
          activeThinking && (!modelInfo || modelInfo.reasoning || activeThinking === 'off')
            ? activeThinking
            : undefined
        const options: MessageOptions = {
          ...(activeModel ? { model: activeModel } : {}),
          ...(sendThinking ? { thinkingLevel: sendThinking } : {})
        }
        const result = await api.startMessage(token, workspaceId, trimmed, images, options)
        get().setDraft(draftKey, '')
        await get().loadSessions(workspaceId)
        if (result.sessionId) {
          const newKey = conversationKey(workspaceId, result.sessionId)
          const defaultThinking = get().defaultThinkingLevel
          get().setSessionModelSnapshot(newKey, {
            model: activeModel ?? get().defaultModel ?? null,
            thinkingLevel:
              sendThinking ??
              (defaultThinking !== 'default' ? defaultThinking : null)
          })
          get().openConversation(workspaceId, result.sessionId)
          return result.sessionId
        }
        get().showToast('已发送，对话还在创建中')
        return ''
      } catch (cause) {
        const message = report(cause, '无法开始新对话。')
        if (get().token) {
          set((state) => ({
            startConversationErrors: { ...state.startConversationErrors, [workspaceId]: message }
          }))
        }
        get().showToast(message, 'error')
        return null
      }
    },

    async stopRun(workspaceId, sessionId) {
      const token = get().token
      if (!token) return false
      const key = conversationKey(workspaceId, sessionId)
      get().patchConversation(key, { stopping: true })
      try {
        await api.stop(token, workspaceId, sessionId)
        return true
      } catch (cause) {
        get().patchConversation(key, { error: report(cause, '无法停止该对话。') })
        return false
      } finally {
        get().patchConversation(key, { stopping: false })
      }
    },

    async answerDialog(workspaceId, sessionId, dialogId, response) {
      const token = get().token
      const key = conversationKey(workspaceId, sessionId)
      const current = get().conversations[key]
      if (!token || !dialogId || current?.answeringDialog) return
      if (!current.dialogQueue.some((dialog) => dialog.id === dialogId)) return
      get().patchConversation(key, { answeringDialog: true })
      // The answered id names the card that was tapped, and only that one
      // leaves the queue. The desktop broadcasts `remote_dialog_closed` before
      // this POST returns, so the close handler has usually promoted the next
      // question already; clearing "the head" here would hide it.
      const drop = (): void => {
        const state = get().conversations[key]
        if (!state) return
        const queue = state.dialogQueue.filter((dialog) => dialog.id !== dialogId)
        get().patchConversation(key, { dialogQueue: queue, dialog: queue[0] ?? null })
      }
      try {
        await api.dialog(token, workspaceId, sessionId, dialogId, response)
        drop()
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 409) {
          drop()
          get().showToast('这个问题已经结束了')
          return
        }
        get().patchConversation(key, { error: report(cause, '无法发送回答。') })
      } finally {
        get().patchConversation(key, { answeringDialog: false })
      }
    },

    async renameSession(workspaceId, sessionId, name) {
      const token = get().token
      const trimmed = name.trim()
      if (!token || !trimmed) return false
      try {
        const result = await api.rename(token, workspaceId, sessionId, trimmed)
        patchSessionList(workspaceId, (list) =>
          list.map((session) => (session.id === sessionId ? { ...session, name: result.name } : session))
        )
        get().showToast('已重命名')
        return true
      } catch (cause) {
        get().showToast(report(cause, '无法重命名。'), 'error')
        return false
      }
    },

    showToast(text, tone = 'polite') {
      if (toastTimer) clearTimeout(toastTimer)
      set({ toast: text, toastTone: tone })
      toastTimer = setTimeout(() => {
        toastTimer = undefined
        set({ toast: '', toastTone: 'polite' })
      }, 3_200)
    },

    clearToast() {
      if (toastTimer) clearTimeout(toastTimer)
      toastTimer = undefined
      set({ toast: '', toastTone: 'polite' })
    },

    openSheet(sheet) {
      set({ sheet })
    },

    dismissInstallHint() {
      storage.dismissInstallHint()
      set({ installHintDismissed: true })
    },

    setCanPromptInstall(available) {
      set({ canPromptInstall: available })
    },

    setConnection(phase) {
      set({ connection: phase })
    }
  }
})

/**
 * The last keystrokes of a draft survive the tab.
 *
 * Drafts are written 300 ms after the last edit; an OS that kills a
 * backgrounded tab does not wait for that timer. The transcript cache already
 * flushes on the same two events.
 */
function flushDraftNow(): void {
  if (!draftTimer) return
  clearTimeout(draftTimer)
  draftTimer = undefined
  storage.saveDrafts(useAppStore.getState().drafts)
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushDraftNow()
  })
  window.addEventListener('pagehide', flushDraftNow)
}

/** The rows the home list shows above the projects. */
export function recentSessions(
  workspaces: RemoteWorkspace[],
  sessions: Record<string, RemoteSession[]>,
  exclude?: ReadonlySet<string>
): { workspace: RemoteWorkspace; session: RemoteSession }[] {
  const rows: { workspace: RemoteWorkspace; session: RemoteSession }[] = []
  for (const workspace of workspaces) {
    for (const session of sessions[workspace.id] ?? []) {
      if (exclude?.has(`${workspace.id}/${session.id}`)) continue
      rows.push({ workspace, session })
    }
  }
  rows.sort((left, right) => right.session.updatedAt - left.session.updatedAt)
  return rows.slice(0, MAX_RECENT_ROWS)
}

/**
 * The busy conversations, the ones blocked on the reader first.
 *
 * A question that is stopping an agent matters more than a run that is merely
 * working, so it takes the top of the band even when it is older.
 */
export function runningRows(activity: RemoteActivity | null): RemoteActivity['runs'] {
  if (!activity) return []
  return [...activity.runs].sort((left, right) => {
    if (left.waitingForDesktop !== right.waitingForDesktop) return left.waitingForDesktop ? -1 : 1
    return right.updatedAt - left.updatedAt
  })
}
