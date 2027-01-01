import { memo, useCallback, useContext, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronRight, ChevronUp, Copy, Database, Ellipsis, GitFork, List, Search, X } from 'lucide-react'
import { useAppStore } from '../store/useAppStore'
import { useConversationScope, useSessionViewSlice } from '../lib/conversation-scope'
import { hasNewOutputBelowFold, type AssistantItem, type UserItem } from '../lib/thread'
import type { Turn } from '../lib/turns'
import { buildTurns, changedTurnsFrom, forkPrompts, hasReplyText, isGoalTurn, orphanToolsForTurn, replyMarkdownOf, roundMetadataForTurns, runWorksInTurn, usageForTurn, userMetadataForTurns } from '../lib/turns'
import { MAX_SEARCH_QUERY_LENGTH } from '@shared/types'
import type { InspectorRequest, ModelInfo } from '@shared/types'
import { collectChanges } from '../lib/changes'
import { artifactsOfTurn } from '../lib/task-panel'
import { isEditingField } from '../lib/editing-field'
import { formatClock, formatCost, formatExactTokens, formatTokens } from '../lib/format'
import { formatNumber } from '../lib/intl'
import { extractSearchSelection, findMatches, hasMatch, splitSnippet, type SearchableChunk, type SearchHit } from '../lib/search'
import { toolSearchChunk } from '../lib/tool-search'
import { modelName } from '../lib/models'
import { scrollBehavior } from '../lib/motion'
import { adjacentTurnIndex, applyScroll, readScrollMemory, rememberScrollMemory, rememberScrollPosition, scrollKeyOf, scrollTopForTurnTop } from '../lib/scroll-memory'
import { readSessionTiming, roundTimingDuration, userTimingDuration } from '../lib/session-timing'
import { readHistoryFirstVisibleTurn, readProcessOpen, writeHistoryFirstVisibleTurn, writeProcessOpen } from '../lib/view-state'
import { useConversationValue } from '../hooks/useConversationValue'
import { matchesAnyShortcut } from '../lib/shortcuts'
import { SearchContext } from '../lib/search-context'
import { CONTEXT_JUMP_EVENT, contextDestination, type ContextDestination, type ContextJumpRequest } from '../lib/context-jump'
import { ContextReveal, useRevealDisclosure } from './conversation/ContextReveal'
import { JUMP_MAIN_TURN_EVENT, readJumpMainTurnId } from '../lib/side-chat-context'
import { UserMessage } from './MessageItem'
import { BashCard } from './ToolCard'
import { ProcessTrail } from './ProcessTrail'
import { FileChangeSummary } from './FileChangeSummary'
import { TurnArtifacts } from './conversation/TurnArtifacts'
import { RunStatusRow } from './RunStatusRow'
import { AssistantMessage } from './conversation/AssistantMessage'
import { ThreadRevealContext, type ThreadRevealController } from './conversation/StreamingText'
import { isLiveRunSummary, RunSummary } from './conversation/RunSummary'
import { TurnActivity } from './conversation/TurnActivity'
import { ErrorNotice, ThreadErrorBanner } from './conversation/ErrorNotice'
import { GoalCompleteRow } from './conversation/GoalCompleteRow'
import { ThreadEnvStoreProvider, useThreadEnv } from './conversation/ThreadEnvContext'
import { SessionRail } from './SessionRail'
import { Popover } from './Popover'
import { ErrorBoundary } from './ErrorBoundary'
import { activityOf } from '../lib/activity'
import { useT } from '../lib/i18n'
import { isRateLimitError } from '../lib/provider-error'
import type { RunState } from '../store/useAppStore'
import '../styles/conversation-stream.css'

const VISIBLE_RECENT_TURNS = 3
const MIN_HIDDEN_MESSAGES = 12
const HISTORY_PAGE_TURNS = 20
/**
 * The page *Load all* walks with — twice the fold's, because a step's fixed
 * cost (a frame, and reconciling what is already mounted) is paid per step.
 */
const LOAD_ALL_PAGE_TURNS = HISTORY_PAGE_TURNS * 2
const SEARCH_INDEX_REFRESH_MS = 120
const MAX_SEARCH_HITS = 50
type SessionTurn = Turn & { user: UserItem }
/** How far from the bottom still counts as "following the output". */
const FOLLOW_RANGE = 80
const EDGE_RANGE = 16
/** Where a chosen turn lands in the reading viewport. */
type TurnJumpAlign = 'center' | 'top'
const searchableChunksByTurn = new WeakMap<Turn, { root?: string; chunks: SearchableChunk[] }>()

type IndexedSearchHit = SearchHit & { turnIndex: number }
type SearchJumpTarget = Pick<SearchHit, 'turnId' | 'messageId' | 'blockKey' | 'source' | 'occurrence'>

interface SearchSnapshot {
  query: string
  sessionKey: string
  root?: string
  turns: Turn[]
  hits: IndexedSearchHit[]
}

interface SearchSource extends Omit<SearchSnapshot, 'hits'> {
  active: boolean
}

/** The text of a turn that the search bar looks through. */
function searchableChunks(turn: Turn, root?: string): SearchableChunk[] {
  const cached = searchableChunksByTurn.get(turn)
  if (cached && cached.root === root) return cached.chunks
  const turnChunks: SearchableChunk[] = []
  const messages = [...turn.assistants, ...turn.steers]
  if (turn.user) messages.push(turn.user)
  messages.sort((left, right) => left.order - right.order)
  for (const message of messages) {
    if (message.kind === 'user') {
      if (message.text.trim()) {
        turnChunks.push({ turnId: turn.id, messageId: message.id, source: 'You', text: message.text })
      }
      continue
    }
    for (const [index, block] of message.blocks.entries()) {
      if (block.type === 'text' && block.text.trim()) {
        turnChunks.push({
          turnId: turn.id,
          messageId: message.id,
          blockKey: `${message.id}-${index}`,
          source: 'Pi',
          text: block.text
        })
      }
    }
  }
  for (const tool of turn.tools) {
    // The arguments of a tool carry whole files, so only the one-line
    // summary of the call goes into the index. Otherwise every word of
    // every edited file turns into a search hit.
    turnChunks.push(toolSearchChunk(tool, turn.id, root))
  }
  searchableChunksByTurn.set(turn, { root, chunks: turnChunks })
  return turnChunks
}

function searchQueryKey(query: string): string {
  return query.trim().toLowerCase()
}

// The fold needs one bit even when highlighting changes on every keystroke.
// Keep the last answer per immutable turn so a live tail does not rescan
// the visible history. The result list is capped and cannot answer this.
const foldMatches = new WeakMap<Turn, { query: string; workspacePath?: string; matched: boolean }>()

function matchesTurn(turn: Turn, workspacePath: string | undefined, query: string): boolean {
  const cached = foldMatches.get(turn)
  if (cached?.query === query && cached.workspacePath === workspacePath) return cached.matched
  const matched = hasMatch(searchableChunks(turn, workspacePath), query)
  foldMatches.set(turn, { query, workspacePath, matched })
  return matched
}

const thinkingMatches = new WeakMap<Turn, { query: string; matched: boolean }>()

function matchesTurnThinking(turn: Turn, query: string): boolean {
  const cached = thinkingMatches.get(turn)
  if (cached?.query === query) return cached.matched
  let matched = false
  outer: for (const message of turn.assistants) {
    for (const block of message.blocks) {
      if (block.type === 'thinking' && !block.redacted && block.text.toLowerCase().includes(query)) {
        matched = true
        break outer
      }
    }
  }
  thinkingMatches.set(turn, { query, matched })
  return matched
}

function matchesSearchContext(
  context: Pick<SearchSnapshot, 'query' | 'sessionKey' | 'root'> | null,
  sessionKey: string,
  root: string | undefined,
  query: string
): boolean {
  return context?.sessionKey === sessionKey && context.root === root && context.query === searchQueryKey(query)
}

/** Reuse hits from untouched turns and scan only the changed suffix. */
function buildSearchSnapshot(
  turns: Turn[],
  query: string,
  root: string | undefined,
  sessionKey: string,
  previous: SearchSnapshot | null
): SearchSnapshot {
  const queryKey = searchQueryKey(query)
  const sameContext = matchesSearchContext(previous, sessionKey, root, query)
  const reusable = sameContext ? previous : null
  if (reusable?.turns === turns) return reusable

  let firstChangedTurn = 0
  if (reusable) {
    const sharedLength = Math.min(turns.length, reusable.turns.length)
    while (firstChangedTurn < sharedLength && turns[firstChangedTurn] === reusable.turns[firstChangedTurn]) {
      firstChangedTurn += 1
    }
  }
  const hits = reusable
    ? reusable.hits.filter((hit) => hit.turnIndex < firstChangedTurn)
    : []

  for (let index = firstChangedTurn; index < turns.length && hits.length < MAX_SEARCH_HITS; index += 1) {
    const turnHits = findMatches(
      searchableChunks(turns[index], root),
      query,
      MAX_SEARCH_HITS - hits.length
    )
    for (const hit of turnHits) hits.push({ ...hit, turnIndex: index })
  }

  return { query: queryKey, sessionKey, root, turns, hits }
}

function searchTextForMessage(item: UserItem | AssistantItem): string {
  if (item.kind === 'user') return item.text
  return item.blocks
    .map((block) => (block.type === 'text' ? block.text : ''))
    .filter(Boolean)
    .join('\n')
}

function normalizeSearchText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase()
}

/**
 * Whether the keyboard focus sits in the side chat panel.
 *
 * Every thread listens for the same window shortcuts, so each one has to decide
 * whether a key belongs to it: the main transcript must ignore keys typed in the
 * side panel, and the side transcript must only answer while its own panel owns
 * the focus — otherwise `Ctrl+F` would open both search bars.
 */
function focusIsInSideSurface(): boolean {
  const active = document.activeElement
  return Boolean(active instanceof Element && active.closest('[data-conversation-surface="side"]'))
}

function useCopy(
  showToast: (text: string, tone?: 'info' | 'warning' | 'error') => void,
  t: (text: string) => string
) {
  const [copied, setCopied] = useState<string | null>(null)

  const copy = useCallback(async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(id)
      window.setTimeout(() => setCopied((current) => (current === id ? null : current)), 1600)
    } catch {
      showToast(t('The clipboard is not available'), 'error')
    }
  }, [showToast, t])

  return { copied, copy }
}

// Returning to a fully expanded conversation can mount tens of thousands of
// elements at once. At either edge we know which turns the reader sees. Keep
// both ends available and fill the middle one batch per committed frame.
// A saved offset in the middle needs the complete layout on the first paint.
function useHistoryRestore(clientKey: string, sessionKey: string, count: number, eligible: boolean) {
  const key = count ? clientKey : undefined
  const initialPage = () => {
    if (!eligible || count <= 100) return { key, edge: 0 }
    const entry = readScrollMemory(sessionKey)
    return { key, edge: !entry || entry.atBottom || entry.top === 0 ? 12 : 0 }
  }
  const [page, setPage] = useState(initialPage)
  if (page.key !== key) setPage(initialPage())
  const edge = eligible && page.key === key && page.edge * 2 < count ? page.edge : 0
  const finish = useCallback(() => {
    setPage(current => current.edge ? { key: current.key, edge: 0 } : current)
  }, [])
  useEffect(() => {
    if (!page.edge) return
    if (!edge) {
      finish()
      return
    }
    const frame = requestAnimationFrame(() => {
      const next = edge + 24
      setPage(current => current === page ? { key, edge: next * 2 < count ? next : 0 } : current)
    })
    return () => cancelAnimationFrame(frame)
  }, [page, key, count, edge, finish])
  return { edge, finish }
}


/**
 * Tiny subscription box for the turn currently under the scrollport's top edge.
 *
 * Only SessionRail reads scrolledTurnId; keeping it out of Thread state
 * means scrolling across 100+ settled turns updates the rail directly without
 * re-rendering Thread or walking visibleTurns on every scroll frame.
 */
class ScrolledTurnStore {
  private value: string | null = null
  private listeners = new Set<() => void>()

  get = (): string | null => this.value

  set(next: string | null): void {
    if (this.value === next) return
    this.value = next
    for (const listener of this.listeners) listener()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

const TrackedSessionRail = memo(function TrackedSessionRail({
  turns,
  activeTurn,
  atBottom,
  lastSessionTurnId,
  scrolledTurnStore,
  onSelect
}: {
  turns: SessionTurn[]
  activeTurn: SessionTurn
  atBottom: boolean
  lastSessionTurnId: string | null
  scrolledTurnStore: ScrolledTurnStore
  onSelect: (turnId: string) => void
}) {
  const scrolledTurnId = useSyncExternalStore(
    scrolledTurnStore.subscribe,
    scrolledTurnStore.get,
    scrolledTurnStore.get
  )
  return (
    <SessionRail
      turns={turns}
      activeTurn={activeTurn}
      activeTurnId={atBottom ? lastSessionTurnId : scrolledTurnId}
      onSelect={onSelect}
    />
  )
})

function directTurnNodes(inner: HTMLDivElement | null, sessionOnly: boolean): HTMLElement[] {
  if (!inner) return []
  const out: HTMLElement[] = []
  for (let i = 0; i < inner.children.length; i += 1) {
    const child = inner.children[i]
    if (!(child instanceof HTMLElement)) continue
    if (!child.hasAttribute('data-turn')) continue
    if (sessionOnly && !child.hasAttribute('data-session-turn')) continue
    out.push(child)
  }
  return out
}

function openChangesInspector(): void {
  window.dispatchEvent(
    new CustomEvent<InspectorRequest>('pi:open-inspector', {
      detail: { tab: 'changes' }
    })
  )
}

export const Thread = memo(function Thread() {
  /**
   * The conversation this transcript shows.
   *
   * Without a provider the default scope is the main chat and the slice resolves
   * to exactly the top-level store fields this component has always read. A side
   * chat panel mounts the same component under its own scope, so one transcript
   * renders both conversations without either one reading the other's state.
   */
  const { surface } = useConversationScope()
  // A side chat is a working conversation like the main one; what it must not
  // borrow are the Main conversation's doors (fork/edit/jump/goal).
  const isMainSurface = surface === 'main'
  const isSideSurface = surface === 'side'
  const slice = useSessionViewSlice()
  const { items, isStreaming, run, transport, retry, cwdWait, models, error, submitSeq, clientKey } = slice
  /**
   * Whether runtime work is open, as opposed to whether Pi has started streaming.
   *
   * A prompt handed to a settled runtime is `queued` before any event
   * arrives, so `isStreaming` alone would hide the row for exactly the moment
   * the reader most wants to know what happened to their message. Manual
   * compaction is also work even though it does not stream an assistant reply.
   */
  const runOpen = isStreaming || Boolean(run.compaction) || (run.phase !== 'idle' && !run.settled)
  const isStreamingRef = useRef(isStreaming || runOpen)
  isStreamingRef.current = isStreaming || runOpen
  const workspacePath = useAppStore((state) => state.workspace?.path)
  // Editing a prompt rewinds the Main session tree, so the pencil belongs to the
  // Main transcript and only to a conversation Pi has already written to disk.
  const activeSessionFile = useAppStore((state) => state.activeSessionFile)
  const historyLoading = slice.hydrating
  const submitMessageEdit = useAppStore((state) => state.submitMessageEdit)
  const forkFromMessage = useAppStore((state) => state.forkFromMessage)
  const forkAfterAnswer = useAppStore((state) => state.forkAfterAnswer)
  const t = useT()
  const showToast = useAppStore((state) => state.showToast)
  const stopSession = useAppStore((state) => state.stopSession)
  const restartSession = useAppStore((state) => state.restartSession)
  const dismissSessionError = useAppStore((state) => state.dismissSessionError)
  const shortcutBindings = useAppStore((state) => state.settings.shortcutBindings)
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const previousItemsRef = useRef(items)
  const previousSubmitSeqRef = useRef(submitSeq)
  const previousRunOpenRef = useRef(runOpen)
  const previousSettledRef = useRef(run.settled)
  const previousErrorRef = useRef(error)
  // A conversation keeps its own reading position even before Pi has written
  // its first file: draft ids are unique, and a draft becomes a file path
  // when the runtime rekeys it. The scope key is already canonical, so the
  // fallback only covers a thread that has no conversation yet — and the two
  // scopes get different fallbacks so a blank side chat cannot inherit the
  // Main transcript's scroll memory.
  const scopeKey = slice.sessionKey
  const sessionKey = scrollKeyOf(scopeKey || undefined, isSideSurface ? 'draft:side' : 'draft')
  const sessionKeyRef = useRef(sessionKey)
  sessionKeyRef.current = sessionKey
  const settledDurationKey = run.settled ? run.durationMs : undefined
  // The startup sync can merge records after this transcript was drawn (the
  // shared store holds samples from the other renderer origin); the revision
  // is what makes the turn rows read them again. UsageBar subscribes to the
  // same counter, so every timing reader refreshes together.
  const timingRevision = useAppStore((state) => state.timingRevision)
  const runDurationsMs = useMemo(
    () => readSessionTiming(sessionKey).runDurationsMs,
    [sessionKey, run.settled, settledDurationKey, items, timingRevision]
  )
  /**
   * Stop the run of the conversation this transcript shows.
   *
   * The keyed action is what keeps the two scopes apart: `stop()` ends whichever
   * conversation is on Main, so pressing the side chat's stop button would abort
   * the run the reader is watching. A thread with no conversation yet has
   * nothing to stop, which is what `stop()` did on an empty view key too.
   */
  const stop = useCallback(() => {
    if (scopeKey) void stopSession(scopeKey)
  }, [stopSession, scopeKey])
  // The banner belongs to the conversation in the same way, so its dismiss is
  // keyed too: `dismissError` would clear the Main chat's banner from a side
  // thread.
  const dismissThreadError = useCallback(
    () => dismissSessionError(scopeKey || undefined),
    [dismissSessionError, scopeKey]
  )
  const retryThreadSession = useCallback(
    () => void restartSession(scopeKey || undefined),
    [restartSession, scopeKey]
  )
  /**
   * Open the in-place editor on a sent prompt.
   *
   * This only remembers which prompt is being edited; nothing in the session
   * moves until Send, so a mistaken pencil press costs a Cancel rather than a
   * rewound branch. A live run is refused here — the rewind needs the
   * conversation idle — with the words the store uses.
   */
  const beginMessageEdit = useCallback((item: UserItem) => {
    const state = useAppStore.getState()
    if (state.forking) return
    if (state.isStreaming || state.run.phase !== 'idle' || state.run.compaction) {
      state.showToast('Wait for the current turn to finish before editing', 'warning')
      return
    }
    setEditingUserId(item.id)
  }, [])
  const cancelMessageEdit = useCallback(() => setEditingUserId(null), [])
  const submitEditedMessage = useCallback(async (item: UserItem, text: string) => {
    // The store rewinds the branch and sends the edited text on it; on success
    // the prompt the editor was open on is gone from the transcript.
    const edited = await submitMessageEdit(item, text)
    if (edited) setEditingUserId(null)
    return edited
  }, [submitMessageEdit])
  // The editor belongs to the conversation it was opened in: another
  // transcript must not inherit an open editor for a message it does not show.
  useEffect(() => {
    setEditingUserId(null)
  }, [sessionKey])
  const previousClientKeyRef = useRef(clientKey)
  /** A conversation switch that still has to place the viewport. */
  const pendingRestoreRef = useRef<string | null>(sessionKey)
  if (previousClientKeyRef.current !== clientKey) {
    previousClientKeyRef.current = clientKey
    pendingRestoreRef.current = sessionKey
    previousSubmitSeqRef.current = submitSeq
    previousRunOpenRef.current = runOpen
    previousSettledRef.current = run.settled
    previousErrorRef.current = error
  }
  const [atBottom, setAtBottom] = useState(true)
  const [hasNewOutput, setHasNewOutput] = useState(false)
  const [atTop, setAtTop] = useState(true)
  /**
   * The prompt the in-place editor is open on, if any.
   *
   * Opening the editor is a view change only: the session moves when Send is
   * pressed (see `submitMessageEdit`). One editor at a time, and none after a
   * conversation switch — the editor belongs to the transcript it was opened
   * in.
   */
  const [editingUserId, setEditingUserId] = useState<string | null>(null)
  const previousScrollTopRef = useRef<number | null>(null)
  const activeRevealsRef = useRef(new Set<symbol>())
  const revealGraceRef = useRef(false)
  const revealGraceFrameRef = useRef(0)
  // A compositor scroll can arrive before its JS scroll event. Check the
  // offset before following so a newly painted line can't undo a wheel step.
  const followOutput = useCallback((node: HTMLDivElement, force = false) => {
    const top = node.scrollTop
    const bottom = node.scrollHeight - node.clientHeight
    const previous = previousScrollTopRef.current
    if (!force && previous !== null && top < previous - 1 && bottom - top > EDGE_RANGE) {
      stickRef.current = false
      return false
    }
    if (bottom - top > 1) node.scrollTop = bottom
    previousScrollTopRef.current = node.scrollTop
    return true
  }, [])
  const revealController = useMemo<ThreadRevealController>(() => ({
    setRevealing(id, active) {
      if (active) {
        if (revealGraceFrameRef.current !== 0) {
          cancelAnimationFrame(revealGraceFrameRef.current)
          revealGraceFrameRef.current = 0
        }
        activeRevealsRef.current.add(id)
        revealGraceRef.current = true
        return
      }
      activeRevealsRef.current.delete(id)
      if (activeRevealsRef.current.size === 0 && revealGraceRef.current && revealGraceFrameRef.current === 0) {
        revealGraceFrameRef.current = requestAnimationFrame(() => {
          revealGraceFrameRef.current = 0
          if (activeRevealsRef.current.size === 0) revealGraceRef.current = false
        })
      }
    },
    noteRevealStep() {
      // StreamingText calls this from its layout effect, after the visible
      // prefix changed and before paint. No second animation clock for scroll.
      const node = scrollRef.current
      if (node && stickRef.current && !pendingRestoreRef.current) followOutput(node)
    }
  }), [followOutput])
  /** One active-turn measurement per frame, not one per scroll event. */
  const activeSyncFrameRef = useRef(0)
  const scrolledTurnStoreRef = useRef<ScrolledTurnStore | null>(null)
  if (!scrolledTurnStoreRef.current) scrolledTurnStoreRef.current = new ScrolledTurnStore()
  const scrolledTurnStore = scrolledTurnStoreRef.current
  const innerRef = useRef<HTMLDivElement>(null)
  const sessionTurnNodesRef = useRef<HTMLElement[]>([])
  const [, setHistoryViewVersion] = useState(0)
  /** True while "load all" walks the fold open a page per frame. */
  const [loadingAllHistory, setLoadingAllHistory] = useState(false)
  const loadAllHistoryToken = useRef(0)
  /**
   * A jump that has to wait for the history fold to open. `align` decides what
   * "reached the turn" means: a rail pick reads forward from its own prompt, so
   * the prompt goes to the top; a side-chat reference centers its turn.
   */
  const pendingTurnJumpRef = useRef<{ turnId: string; align: TurnJumpAlign } | null>(null)
  const { copied, copy } = useCopy(showToast, t)

  const [searchOpen, setSearchOpen] = useState(false)
  const [searchResultsOpen, setSearchResultsOpen] = useState(false)
  const [query, setQuery] = useState('')
  const deferredSearchQuery = useDeferredValue(searchOpen ? query : '')
  const [hitIndex, setHitIndex] = useState(0)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const searchResultsId = useId()
  const searchReturnFocusRef = useRef<HTMLElement | null>(null)
  const searchJumpedRef = useRef(false)
  const jumpHitIndexRef = useRef<number | null>(null)
  const pendingJumpTargetRef = useRef<{ target: SearchJumpTarget; query: string } | null>(null)
  const activeSearchMarkRef = useRef<HTMLElement | null>(null)

  const openSearch = useCallback(() => {
    const active = document.activeElement
    if (active instanceof HTMLElement && !active.closest('.thread-search')) {
      searchReturnFocusRef.current = active
    }
    const selection = window.getSelection()
    const container = scrollRef.current
    if (
      selection &&
      !selection.isCollapsed &&
      container &&
      selection.anchorNode &&
      selection.focusNode &&
      container.contains(selection.anchorNode) &&
      container.contains(selection.focusNode)
    ) {
      const selected = extractSearchSelection(selection.toString(), MAX_SEARCH_QUERY_LENGTH)
      if (selected) {
        setQuery(selected)
        setHitIndex(0)
      }
    }
    setSearchOpen(true)
    requestAnimationFrame(() => {
      const input = searchInputRef.current
      if (!input) return
      input.focus()
      input.select()
    })
  }, [])

  const closeSearch = useCallback(() => {
    const active = document.activeElement
    const insideSearch = active instanceof HTMLElement && Boolean(active.closest('.thread-search'))
    const returnTo = searchReturnFocusRef.current
    searchReturnFocusRef.current = null
    searchJumpedRef.current = false
    pendingJumpTargetRef.current = null
    setSearchOpen(false)
    setSearchResultsOpen(false)
    setQuery('')
    if (insideSearch) {
      requestAnimationFrame(() => {
        if (returnTo && returnTo !== document.body && returnTo.isConnected && !returnTo.closest('[inert]')) {
          returnTo.focus({ preventScroll: true })
          return
        }
        scrollRef.current?.focus({ preventScroll: true })
      })
    }
  }, [])

  const turns = useMemo(() => buildTurns(items), [items])
  const userMetadata = userMetadataForTurns(turns)
  const userTimestampCounts = userMetadata.timestampCounts
  const roundMetadata = roundMetadataForTurns(turns)
  const roundTimestampCounts = roundMetadata.timestampCounts
  const sessionTurnsCacheRef = useRef<{
    sessionKey: string
    turns: Turn[]
    userCount: number
    value: SessionTurn[]
  } | null>(null)
  const cachedSessionTurns = sessionTurnsCacheRef.current
  let sessionTurns: SessionTurn[]
  if (
    !cachedSessionTurns ||
    cachedSessionTurns.sessionKey !== sessionKey ||
    cachedSessionTurns.userCount !== userMetadata.userCount
  ) {
    sessionTurns = turns.filter((turn): turn is SessionTurn => Boolean(turn.user))
  } else if (cachedSessionTurns.turns === turns) {
    sessionTurns = cachedSessionTurns.value
  } else {
    const firstChangedTurn = changedTurnsFrom(turns, cachedSessionTurns.turns)
    sessionTurns = firstChangedTurn !== undefined && firstChangedTurn >= turns.length - 1
      ? cachedSessionTurns.value
      : turns.filter((turn): turn is SessionTurn => Boolean(turn.user))
  }
  sessionTurnsCacheRef.current = {
    sessionKey,
    turns,
    userCount: userMetadata.userCount,
    value: sessionTurns
  }
  // Callbacks that only look a turn up must not change identity on every
  // streamed delta; they read the latest turns through this ref instead.
  const turnsRef = useRef(turns)
  turnsRef.current = turns
  const lastSessionTurn = userMetadata.lastUserTurnIndex >= 0
    ? turns[userMetadata.lastUserTurnIndex] as SessionTurn
    : undefined
  const lastSessionTurnId = sessionTurns.at(-1)?.id ?? null
  const syncActiveTurn = useCallback((container: HTMLDivElement) => {
    let nodes = sessionTurnNodesRef.current
    if (nodes.length === 0 || !nodes[0]?.isConnected) {
      nodes = directTurnNodes(innerRef.current, true)
      sessionTurnNodesRef.current = nodes
    }
    if (nodes.length === 0) {
      scrolledTurnStore.set(null)
      return
    }
    const threshold = container.getBoundingClientRect().top + 96
    let low = 0
    let high = nodes.length - 1
    let best = 0
    while (low <= high) {
      const mid = (low + high) >> 1
      if (nodes[mid].getBoundingClientRect().top <= threshold) {
        best = mid
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    scrolledTurnStore.set(nodes[best]?.dataset.turn ?? null)
  }, [scrolledTurnStore])
  const hiddenTurnCount = Math.max(0, turns.length - VISIBLE_RECENT_TURNS)
  const hiddenMessageCountRef = useRef<{
    sessionKey: string
    firstHiddenTurn: number
    turns: Turn[]
    count: number
  } | null>(null)
  const messagesBeforeTurn = (firstHiddenTurn: number): number => {
    const cached = hiddenMessageCountRef.current
    if (
      cached &&
      cached.sessionKey === sessionKey &&
      cached.firstHiddenTurn === firstHiddenTurn &&
      (cached.turns === turns || firstHiddenTurn === 0 ||
        (changedTurnsFrom(turns, cached.turns) ?? -1) >= firstHiddenTurn)
    ) {
      cached.turns = turns
      return cached.count
    }
    const count = turns
      .slice(0, firstHiddenTurn)
      .reduce((total, turn) => total + Number(Boolean(turn.user)) + turn.assistants.length, 0)
    hiddenMessageCountRef.current = { sessionKey, firstHiddenTurn, turns, count }
    return count
  }
  const savedHistoryStart = readHistoryFirstVisibleTurn(sessionKey)
  const pendingJump = useAppStore((state) => state.pendingJump)
  const { edge: restoreEdge, finish: finishRestore } = useHistoryRestore(
    clientKey, sessionKey, turns.length,
    savedHistoryStart === 0 && !runOpen && !searchOpen && !pendingJump
  )
  let firstVisibleTurn: number
  if (savedHistoryStart === undefined) {
    firstVisibleTurn = messagesBeforeTurn(hiddenTurnCount) >= MIN_HIDDEN_MESSAGES
      ? hiddenTurnCount
      : 0
  } else {
    firstVisibleTurn = Math.min(savedHistoryStart, hiddenTurnCount)
  }
  const historyCollapsed = firstVisibleTurn > 0
  const hiddenMessageCount = historyCollapsed ? messagesBeforeTurn(firstVisibleTurn) : 0
  const visibleTurns = useMemo(
    () => firstVisibleTurn > 0 ? turns.slice(firstVisibleTurn) : turns,
    [turns, firstVisibleTurn]
  )
  useLayoutEffect(() => {
    sessionTurnNodesRef.current = directTurnNodes(innerRef.current, true)
  }, [visibleTurns, restoreEdge, sessionKey])
  const foldQuery = searchQueryKey(deferredSearchQuery)
  const canFork = isMainSurface && Boolean(activeSessionFile)
  const nextPromptAfterTurn = useMemo(
    () => canFork ? forkPrompts(turns) : undefined,
    [canFork, turns]
  )
  // The live RunSummary belongs to the turn that holds the run's prompt, not
  // to whichever turn is last. A run is minted when `agent_start` arrives,
  // before Pi echoes that prompt — seconds on a cold start — and keying off
  // "last turn" made the previous answer wear the live summary, unfold its
  // process and lose its copy actions until the prompt landed. Until a turn
  // owns the run, the standalone status row below the transcript is what
  // says the request is on its way.
  const liveRunSummaryInTurn =
    isLiveRunSummary(run) && visibleTurns.length > 0 && runWorksInTurn(run, visibleTurns[visibleTurns.length - 1])
  // The per-turn status row carries the live reading whenever the last turn
  // owns the run — its prompt, or the notices it holds. A manual compaction on
  // an otherwise settled conversation is one of those: `run.compaction` is set
  // while `run.settled` stays true, so `isLiveRunSummary` says no, and gating
  // the standalone row on it alone said "Compacting context…" twice — once in
  // the turn and once below the transcript. The standalone row is only for a
  // run no turn owns yet.
  const liveStatusInTurn =
    visibleTurns.length > 0 && runWorksInTurn(run, visibleTurns[visibleTurns.length - 1])
  const revealOlderHistory = useCallback(() => {
    if (firstVisibleTurn === 0) return
    writeHistoryFirstVisibleTurn(sessionKey, Math.max(0, firstVisibleTurn - HISTORY_PAGE_TURNS))
    setHistoryViewVersion((version) => version + 1)
  }, [firstVisibleTurn, sessionKey])
  // The chain below reads these between frames, after React has committed the
  // page it asked for; a ref is the only value it can trust.
  const firstVisibleTurnRef = useRef(firstVisibleTurn)
  firstVisibleTurnRef.current = firstVisibleTurn
  useEffect(() => {
    // A different conversation (or an unmount) cancels a load in flight: the
    // chain writes the view state of the session it started in.
    loadAllHistoryToken.current = 0
    setLoadingAllHistory(false)
    return () => {
      loadAllHistoryToken.current = 0
    }
  }, [sessionKey])
  /**
   * Open the whole folded history, one page per frame.
   *
   * A single mount of 400 turns blocks for about a second, and the reader
   * cannot see anything happen while it does. Walking the same page size the
   * button uses keeps every frame short, and the row counts down as the
   * history fills in.
   */
  const loadAllHistory = useCallback(() => {
    if (firstVisibleTurnRef.current === 0) return
    const token = (loadAllHistoryToken.current += 1)
    const key = sessionKey
    setLoadingAllHistory(true)
    const step = () => {
      if (loadAllHistoryToken.current !== token || sessionKeyRef.current !== key) return
      const current = firstVisibleTurnRef.current
      if (current === 0) {
        setLoadingAllHistory(false)
        return
      }
      writeHistoryFirstVisibleTurn(key, Math.max(0, current - LOAD_ALL_PAGE_TURNS))
      setHistoryViewVersion((version) => version + 1)
      requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  }, [sessionKey])
  const expandHistory = useCallback(() => {
    finishRestore()
    writeHistoryFirstVisibleTurn(sessionKey, 0)
    setHistoryViewVersion((version) => version + 1)
  }, [sessionKey, finishRestore])
  const visibleUserCount = firstVisibleTurn > 0
    ? visibleTurns.reduce((count, turn) => count + Number(Boolean(turn.user)), 0)
    : userMetadata.userCount
  let visibleUserOrdinal = firstVisibleTurn > 0
    ? userMetadata.userCount - visibleUserCount
    : 0
  const visibleRoundCount = firstVisibleTurn > 0
    ? visibleTurns.reduce((count, turn) => count + Number(Boolean(turn.roundBreak)), 0)
    : roundMetadata.roundCount
  let visibleRoundOrdinal = firstVisibleTurn > 0
    ? roundMetadata.roundCount - visibleRoundCount
    : 0
  const hasSearchQuery = searchOpen && Boolean(query.trim())
  const searchRoot = workspacePath
  const latestSearchSourceRef = useRef<SearchSource>({
    turns,
    root: searchRoot,
    sessionKey,
    query,
    active: hasSearchQuery
  })
  latestSearchSourceRef.current = { turns, root: searchRoot, sessionKey, query, active: hasSearchQuery }
  const searchSnapshotRef = useRef<SearchSnapshot | null>(null)
  const scheduledSearchContextRef = useRef<Pick<SearchSnapshot, 'query' | 'sessionKey' | 'root'> | null>(null)
  const searchRefreshTimerRef = useRef<number | null>(null)
  const [searchRefreshVersion, setSearchRefreshVersion] = useState(0)
  const hits: SearchHit[] = useMemo(() => {
    if (!hasSearchQuery) return []
    const previous = searchSnapshotRef.current
    if (previous && matchesSearchContext(previous, sessionKey, searchRoot, query) && previous.turns !== turns) {
      return previous.hits
    }
    const next = buildSearchSnapshot(turns, query, searchRoot, sessionKey, previous)
    searchSnapshotRef.current = next
    return next.hits
  }, [hasSearchQuery, query, sessionKey, searchRoot, turns, searchRefreshVersion])

  useEffect(() => {
    if (!hasSearchQuery) {
      if (searchRefreshTimerRef.current !== null) {
        window.clearTimeout(searchRefreshTimerRef.current)
        searchRefreshTimerRef.current = null
      }
      scheduledSearchContextRef.current = null
      searchSnapshotRef.current = null
      return
    }

    if (
      searchRefreshTimerRef.current !== null &&
      !matchesSearchContext(scheduledSearchContextRef.current, sessionKey, searchRoot, query)
    ) {
      window.clearTimeout(searchRefreshTimerRef.current)
      searchRefreshTimerRef.current = null
      scheduledSearchContextRef.current = null
    }

    const snapshot = searchSnapshotRef.current
    if (snapshot && matchesSearchContext(snapshot, sessionKey, searchRoot, query) && snapshot.turns === turns) {
      if (searchRefreshTimerRef.current !== null) {
        window.clearTimeout(searchRefreshTimerRef.current)
        searchRefreshTimerRef.current = null
        scheduledSearchContextRef.current = null
      }
      return
    }
    if (searchRefreshTimerRef.current !== null) return

    scheduledSearchContextRef.current = { query: searchQueryKey(query), sessionKey, root: searchRoot }
    searchRefreshTimerRef.current = window.setTimeout(() => {
      searchRefreshTimerRef.current = null
      scheduledSearchContextRef.current = null
      const latest = latestSearchSourceRef.current
      if (!latest.active) return
      const previous = searchSnapshotRef.current
      const next = buildSearchSnapshot(latest.turns, latest.query, latest.root, latest.sessionKey, previous)
      if (next === previous) return
      searchSnapshotRef.current = next
      setSearchRefreshVersion((version) => version + 1)
    }, SEARCH_INDEX_REFRESH_MS)
  }, [hasSearchQuery, query, sessionKey, searchRoot, turns])
  useEffect(() => {
    return () => {
      if (searchRefreshTimerRef.current !== null) {
        window.clearTimeout(searchRefreshTimerRef.current)
        searchRefreshTimerRef.current = null
      }
      scheduledSearchContextRef.current = null
    }
  }, [])
  useEffect(() => {
    if (hits.length === 0) {
      setSearchResultsOpen(false)
      setHitIndex(0)
      return
    }
    setHitIndex((current) => Math.min(current, hits.length - 1))
  }, [hits.length])

  /**
   * What Pi is doing right now.
   *
   * Derived from the run state and from the tool call that is actually
   * executing — not from the last tool in the list, which may have finished
   * a while ago. This is the fallback when no live turn summary is available.
   */
  const activeTools = runOpen ? turns.at(-1)?.tools : undefined
  const activity = useMemo(() => {
    if (!activeTools) return undefined
    // A running tool is the one that is executing; a proposed one has not
    // started, so it is not what the agent is doing this second.
    const tool = activeTools.findLast(item => item.status === 'running') ??
      activeTools.findLast(item => item.status === 'proposed')
    return tool ? activityOf(tool) : undefined
  }, [activeTools])

  useLayoutEffect(() => {
    const node = scrollRef.current
    if (!node) return
    const previousItems = previousItemsRef.current
    const itemsChanged = previousItems !== items
    previousItemsRef.current = items
    const submitChanged = previousSubmitSeqRef.current !== submitSeq
    previousSubmitSeqRef.current = submitSeq
    const runOpenChanged = previousRunOpenRef.current !== runOpen
    previousRunOpenRef.current = runOpen
    const settledChanged = previousSettledRef.current !== run.settled
    previousSettledRef.current = run.settled
    const errorChanged = previousErrorRef.current !== error && Boolean(error)
    previousErrorRef.current = error

    const lastItem = items[items.length - 1]
    const previousLastItem = previousItems[previousItems.length - 1]
    const newTailEntry =
      itemsChanged &&
      items.length > previousItems.length &&
      previousItems.length > 0 &&
      lastItem !== previousLastItem &&
      (lastItem?.kind === 'user' || lastItem?.kind === 'bash')

    if (submitChanged || (newTailEntry && !pendingRestoreRef.current)) {
      pendingRestoreRef.current = null
      pendingTurnJumpRef.current = null
      pendingJumpTargetRef.current = null
      stickRef.current = true
    }

    // A conversation switch has priority over following the live edge: put
    // the reader back where they left that conversation, or at the bottom
    // when it is the first visit. If the transcript is still hydrating, the
    // restore waits for the first items instead of anchoring to an empty box.
    if (pendingRestoreRef.current) {
      if (items.length === 0) return
      pendingRestoreRef.current = null
      const entry = readScrollMemory(sessionKey)
      const restored = applyScroll(node, entry, FOLLOW_RANGE)
      node.scrollTo({ top: restored.top, behavior: 'instant' })
      previousScrollTopRef.current = node.scrollTop
      const distanceToBottom = node.scrollHeight - node.scrollTop - node.clientHeight
      stickRef.current = restored.stick
      setAtBottom(distanceToBottom <= EDGE_RANGE)
      setAtTop(node.scrollTop <= EDGE_RANGE)
      if (distanceToBottom > EDGE_RANGE) syncActiveTurn(node)
      return
    }

    if (
      !stickRef.current &&
      itemsChanged &&
      hasNewOutputBelowFold(previousItems, items, runOpen)
    ) {
      setHasNewOutput(true)
    }

    const shouldFollow =
      stickRef.current &&
      (itemsChanged || submitChanged || runOpenChanged || settledChanged || errorChanged) &&
      (items.length > 0 || runOpen || Boolean(error))
    if (!shouldFollow) return
    // While the cursor is draining a text block the store can be several
    // deltas ahead of the DOM. Scroll on its paints, not on those arrivals.
    if (activeRevealsRef.current.size && lastItem?.kind === 'assistant' && lastItem.streaming &&
      !submitChanged && !runOpenChanged && !settledChanged && !errorChanged) return
    if (!followOutput(node, submitChanged || newTailEntry)) return
    setAtBottom(true)
    setAtTop(node.scrollTop <= EDGE_RANGE)
    rememberScrollMemory(sessionKey, node, FOLLOW_RANGE)
    // While following the live edge the active turn is the last one by
    // definition; measuring every visible turn on every streamed delta is
    // wasted layout work.
  }, [items, submitSeq, runOpen, run.settled, error, historyCollapsed, sessionKey, syncActiveTurn, followOutput])

  const restoreEdgeRef = useRef(restoreEdge)
  useLayoutEffect(() => {
    const node = scrollRef.current
    const filling = restoreEdgeRef.current > 0
    restoreEdgeRef.current = restoreEdge
    if (!node || !filling || !stickRef.current || pendingRestoreRef.current) return
    // A wheel step can precede its scroll event by a frame. Never snap
    // back to the end while that event is waiting for the next paint.
    const previous = previousScrollTopRef.current
    if (previous !== null && node.scrollTop < previous &&
      node.scrollHeight - node.scrollTop - node.clientHeight > EDGE_RANGE) {
      stickRef.current = false
      return
    }
    node.scrollTo({ top: node.scrollHeight, behavior: 'instant' })
    previousScrollTopRef.current = node.scrollTop
  }, [restoreEdge])

  // A reader who scrolls up is reading, not watching: the follow stops and
  // only a click brings it back. The window is generous enough that a
  // half-line of layout does not switch the mode. Every scroll also records
  // the position for the conversation it belongs to.
  useEffect(() => {
    const node = scrollRef.current
    if (!node) return
    previousScrollTopRef.current = node.scrollTop
    const scheduleActiveSync = () => {
      if (activeSyncFrameRef.current !== 0) return
      activeSyncFrameRef.current = requestAnimationFrame(() => {
        activeSyncFrameRef.current = 0
        syncActiveTurn(node)
      })
    }
    const onScroll = () => {
      const distance = node.scrollHeight - node.scrollTop - node.clientHeight
      const previousScrollTop = previousScrollTopRef.current
      const scrolledUp = previousScrollTop !== null && node.scrollTop < previousScrollTop
      const restoring = restoreEdgeRef.current > 0
      if (restoring && distance > EDGE_RANGE && node.scrollTop > EDGE_RANGE) {
        // A normal wheel step stays within the mounted turns. Only a jump
        // close to the gap should interrupt the batches with a full mount.
        const gap = node.querySelectorAll<HTMLElement>('.thread__restoring')
        const viewport = node.getBoundingClientRect()
        const margin = node.clientHeight / 2
        if (gap.length && gap[0].getBoundingClientRect().top < viewport.bottom + margin &&
          gap[gap.length - 1].getBoundingClientRect().bottom > viewport.top - margin) {
          finishRestore()
        }
      }
      previousScrollTopRef.current = node.scrollTop
      const watching = restoring || isStreamingRef.current || activeRevealsRef.current.size > 0
      stickRef.current = (watching ? distance <= EDGE_RANGE : distance < FOLLOW_RANGE) ||
        (stickRef.current && !scrolledUp)
      setAtBottom(distance <= EDGE_RANGE)
      setAtTop(node.scrollTop <= EDGE_RANGE)
      rememberScrollMemory(sessionKey, node, watching ? EDGE_RANGE + 1 : FOLLOW_RANGE)
      // At the live edge the active turn is the last one by definition; the
      // follow itself fires scroll events on every streamed delta, and
      // measuring every mounted turn there would be layout work no reader
      // sees. Off the edge, one measurement per frame is enough.
      if (distance > EDGE_RANGE) scheduleActiveSync()
    }
    node.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      node.removeEventListener('scroll', onScroll)
      if (activeSyncFrameRef.current !== 0) {
        cancelAnimationFrame(activeSyncFrameRef.current)
        activeSyncFrameRef.current = 0
      }
    }
  }, [sessionKey, syncActiveTurn, finishRestore])

  // The composer is a sibling, so growing it reduces the transcript's
  // client height without a scroll event. Keep following when the viewport
  // shrinks or while the stream is actively appending, never when a user
  // expands a settled tool or process accordion.
  useEffect(() => {
    const node = scrollRef.current
    if (!node || typeof ResizeObserver === 'undefined') return
    let previousClientHeight = node.clientHeight
    const observer = new ResizeObserver(() => {
      const clientHeight = node.clientHeight
      const shrank = clientHeight < previousClientHeight
      const grew = clientHeight > previousClientHeight
      previousClientHeight = clientHeight
      const distance = node.scrollHeight - node.scrollTop - clientHeight
      const revealing = activeRevealsRef.current.size > 0 || revealGraceRef.current
      if (stickRef.current && (shrank || isStreamingRef.current || revealing) && distance > 1) {
        if (followOutput(node)) rememberScrollMemory(sessionKeyRef.current, node, FOLLOW_RANGE)
      } else if (stickRef.current && grew) {
        previousScrollTopRef.current = node.scrollTop
      }
      const nextAtBottom = node.scrollHeight - node.scrollTop - clientHeight <= EDGE_RANGE
      const nextAtTop = node.scrollTop <= EDGE_RANGE
      setAtBottom((previous) => (previous === nextAtBottom ? previous : nextAtBottom))
      setAtTop((previous) => (previous === nextAtTop ? previous : nextAtTop))
    })
    observer.observe(node)
    const content = node.querySelector('.thread__inner')
    if (content) observer.observe(content)
    return () => observer.disconnect()
  }, [followOutput])

  // `Ctrl+F` (and the View menu's `pi:search-conversation` event) searches the
  // conversation, the way every other editor does.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (document.querySelector('[aria-modal="true"]')) return
      if (focusIsInSideSurface() !== isSideSurface) return
      if (matchesAnyShortcut(event, 'search-conversation', shortcutBindings)) {
        // A field the reader is typing in keeps the chord: without this, a
        // find box, a rename or the terminal lost the focus and their text.
        // The composer is the exception, where searching the conversation is
        // what `Ctrl+F` means and the draft survives a focus move.
        if (isEditingField(document.activeElement)) return
        event.preventDefault()
        openSearch()
        return
      }
      if (event.key === 'Escape' && searchOpen) {
        if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return
        event.preventDefault()
        closeSearch()
      }
    }
    const onSearchConversation = () => {
      if (document.querySelector('[aria-modal="true"]')) return
      if (focusIsInSideSurface() !== isSideSurface) return
      openSearch()
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('pi:search-conversation', onSearchConversation)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('pi:search-conversation', onSearchConversation)
    }
  }, [isSideSurface, searchOpen, openSearch, closeSearch, shortcutBindings])

  useEffect(() => {
    const jumpHitIndex = jumpHitIndexRef.current
    jumpHitIndexRef.current = null
    searchJumpedRef.current = jumpHitIndex !== null
    setHitIndex(jumpHitIndex ?? 0)
  }, [query])

  // Development aid: open the search bar with a query for screenshots.
  useEffect(() => {
    const dev = (window as unknown as { __piDesktopDev?: { search?: string } }).__piDesktopDev
    if (!dev?.search) return
    setSearchOpen(true)
    setQuery(dev.search)
  }, [])

  /** A short highlight so the eye lands where the jump put it. */
  const flashTurn = useCallback((node: HTMLElement) => {
    node.classList.remove('turn--flash')
    // Force a reflow so the animation can run again on the same turn.
    void node.offsetWidth
    node.classList.add('turn--flash')
    window.setTimeout(() => node.classList.remove('turn--flash'), 1400)
  }, [])

  /**
   * Put a turn where its reader asked for it. A rail pick reads forward from
   * the prompt it picked, so the prompt becomes the top of the viewport.
   */
  const placeTurn = useCallback((node: HTMLElement, align: TurnJumpAlign) => {
    const container = scrollRef.current
    if (!container) return
    if (align === 'center') {
      node.scrollIntoView({ block: 'center', behavior: scrollBehavior() })
      return
    }
    const stickySearch = container.querySelector<HTMLElement>('.thread-search')
    const turnTop =
      node.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
    container.scrollTo({
      top: scrollTopForTurnTop(container, turnTop, stickySearch?.offsetHeight ?? 0),
      behavior: scrollBehavior()
    })
  }, [])

  const jumpToTurn = useCallback(
    (turnId: string, align: TurnJumpAlign = 'center') => {
      const turnIndex = turnsRef.current.findIndex((turn) => turn.id === turnId)
      if (turnIndex < 0) return
      const edge = restoreEdgeRef.current
      if (turnIndex < firstVisibleTurn || (edge && turnIndex >= edge && turnIndex < turnsRef.current.length - edge)) {
        pendingTurnJumpRef.current = { turnId, align }
        expandHistory()
        return
      }
      const node = scrollRef.current?.querySelector<HTMLElement>(`[data-turn="${turnId}"]`)
      if (!node) return
      stickRef.current = false
      setAtBottom(false)
      placeTurn(node, align)
      flashTurn(node)
    },
    [firstVisibleTurn, expandHistory, placeTurn, flashTurn]
  )

  /** A rail tick is a prompt, so its click reads from that prompt downward. */
  const jumpToTurnTop = useCallback(
    (turnId: string) => jumpToTurn(turnId, 'top'),
    [jumpToTurn]
  )

  const placeReadingTarget = useCallback((container: HTMLElement, destination: HTMLElement, behavior: ScrollBehavior) => {
    const bounds = destination.getBoundingClientRect()
    const searchHeight = container.querySelector<HTMLElement>('.thread-search')?.offsetHeight ?? 0
    const viewportTop = container.getBoundingClientRect().top
    const readingHeight = container.clientHeight - searchHeight
    const centerOffset = Math.max(0, (readingHeight - bounds.height) / 2)
    stickRef.current = false
    setAtBottom(false)
    container.scrollTo({
      top: container.scrollTop + bounds.top - viewportTop - searchHeight - centerOffset,
      behavior
    })
  }, [])

  const placeSearchHit = useCallback((target: SearchJumpTarget) => {
    const container = scrollRef.current
    const turn = container?.querySelector<HTMLElement>(`[data-turn="${CSS.escape(target.turnId)}"]`)
    if (!container || !turn) return false

    const key = target.blockKey ?? target.messageId
    const attribute = target.source === 'Tool' ? 'data-tool-id' : 'data-search-chunk'
    const chunk = key ? turn.querySelector<HTMLElement>(`[${attribute}="${CSS.escape(key)}"]`) : null
    const mark = chunk?.querySelectorAll<HTMLElement>('.md mark')[target.occurrence]
    activeSearchMarkRef.current?.classList.remove('thread-search-current')
    activeSearchMarkRef.current = mark ?? null
    mark?.classList.add('thread-search-current')

    const destination = mark ?? chunk ?? turn
    placeReadingTarget(container, destination, scrollBehavior())
    if (!mark) flashTurn(destination)
    return true
  }, [flashTurn, placeReadingTarget])

  const jumpToHit = useCallback((hit: SearchHit | undefined) => {
    if (!hit) return
    pendingJumpTargetRef.current = null
    if (deferredSearchQuery === query && placeSearchHit(hit)) return
    pendingJumpTargetRef.current = { target: hit, query }
    const turnIndex = turnsRef.current.findIndex((turn) => turn.id === hit.turnId)
    if (turnIndex >= 0 && turnIndex < firstVisibleTurn) expandHistory()
  }, [deferredSearchQuery, query, placeSearchHit, firstVisibleTurn, expandHistory])

  useLayoutEffect(() => {
    const jump = pendingTurnJumpRef.current
    if (!jump || firstVisibleTurn > 0) return
    const node = scrollRef.current?.querySelector<HTMLElement>(`[data-turn="${jump.turnId}"]`)
    if (!node) return
    pendingTurnJumpRef.current = null
    stickRef.current = false
    setAtBottom(false)
    placeTurn(node, jump.align)
    flashTurn(node)
  }, [firstVisibleTurn, restoreEdge, turns, placeTurn, flashTurn])

  const stepHit = useCallback(
    (delta: number) => {
      if (hits.length === 0) return
      const next = !searchJumpedRef.current
        ? delta >= 0
          ? 0
          : hits.length - 1
        : (hitIndex + delta + hits.length) % hits.length
      searchJumpedRef.current = true
      setHitIndex(next)
      jumpToHit(hits[next])
    },
    [hits, hitIndex, jumpToHit]
  )

  // `Alt+↑` / `Alt+↓` walk through the turns, which is faster than scrolling
  // a long conversation by hand.
  const jumpTurn = useCallback((direction: -1 | 1) => {
    const container = scrollRef.current
    if (!container) return
    const visibleTurnNodes = directTurnNodes(innerRef.current, false)
    if (visibleTurnNodes.length === 0) return

    const containerTop = container.getBoundingClientRect().top
    const scrollTop = container.scrollTop
    const index = adjacentTurnIndex(visibleTurnNodes.length, direction,
      (i) => visibleTurnNodes[i].getBoundingClientRect().top - containerTop)
    const entry = visibleTurnNodes[index]
    if (!entry) {
      if (direction === -1 && firstVisibleTurn > 0) {
        const previous = turnsRef.current[firstVisibleTurn - 1]
        if (previous) {
          pendingTurnJumpRef.current = { turnId: previous.id, align: 'top' }
          expandHistory()
        }
      }
      return
    }

    stickRef.current = false
    const offset = entry.getBoundingClientRect().top - containerTop + scrollTop
    container.scrollTo({ top: offset - 8, behavior: scrollBehavior() })
    flashTurn(entry)
  }, [firstVisibleTurn, expandHistory, flashTurn])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (document.querySelector('[aria-modal="true"]')) return
      if (focusIsInSideSurface() !== isSideSurface) return
      // Turn jumps scroll the reading surface; a field the reader is typing in
      // keeps the chord for itself (the composer is exempt through the same
      // predicate, where the jump is part of reading while you write).
      if (isEditingField(document.activeElement)) return
      if (matchesAnyShortcut(event, 'previous-turn', shortcutBindings)) {
        event.preventDefault()
        jumpTurn(-1)
        return
      }
      if (matchesAnyShortcut(event, 'next-turn', shortcutBindings)) {
        event.preventDefault()
        jumpTurn(1)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isSideSurface, jumpTurn, shortcutBindings])

  // Side Chat reference chips jump back to the exact Main turn they quote, so
  // only the Main transcript answers them: the turn they name does not exist in
  // the side conversation.
  useEffect(() => {
    if (!isMainSurface) return
    const onJumpMainTurn = (event: Event) => {
      const turnId = readJumpMainTurnId(event)
      if (!turnId) return
      jumpToTurn(turnId, 'center')
    }
    window.addEventListener(JUMP_MAIN_TURN_EVENT, onJumpMainTurn)
    return () => window.removeEventListener(JUMP_MAIN_TURN_EVENT, onJumpMainTurn)
  }, [jumpToTurn, isMainSurface])

  useEffect(() => {
    if (atBottom) setHasNewOutput(false)
  }, [atBottom])

  useEffect(() => {
    setHasNewOutput(false)
  }, [sessionKey])

  const scrollToBottom = () => {
    const node = scrollRef.current
    if (!node) return
    stickRef.current = true
    setHasNewOutput(false)
    const live = isStreamingRef.current || activeRevealsRef.current.size > 0
    node.scrollTo({ top: node.scrollHeight, behavior: live ? 'instant' : scrollBehavior() })
    previousScrollTopRef.current = node.scrollTop
    rememberScrollPosition(sessionKey, { top: node.scrollHeight, atBottom: true })
  }

  const scrollToTop = () => {
    const node = scrollRef.current
    if (!node) return
    stickRef.current = false
    node.scrollTo({ top: 0, behavior: scrollBehavior() })
    rememberScrollPosition(sessionKey, { top: 0, atBottom: false })
  }

  // A conversation-search hit from the sidebar asks for a message, and the
  // thread is the only thing that knows where that message is on screen. The
  // request is cleared once the turn has been reached either way, so a hit
  // that no longer exists cannot keep the thread from scrolling again.
  const consumeJump = useAppStore((state) => state.consumeJump)

  const [contextJump, setContextJump] = useState<(ContextDestination & { sessionKey: string }) | null>(null)
  useEffect(() => {
    if (!isMainSurface) return
    const navigate = (event: Event) => {
      const request = (event as CustomEvent<ContextJumpRequest>).detail
      if (request?.sessionKey !== sessionKey) return
      const target = contextDestination(turnsRef.current, request.anchor)
      if (!target) return
      event.preventDefault()
      pendingTurnJumpRef.current = null
      pendingJumpTargetRef.current = null
      stickRef.current = false
      finishRestore()
      const index = turnsRef.current.findIndex(turn => turn.id === target.turnId)
      if (index < firstVisibleTurnRef.current) writeHistoryFirstVisibleTurn(sessionKey, index)
      setContextJump({ ...target, sessionKey })
    }
    window.addEventListener(CONTEXT_JUMP_EVENT, navigate)
    return () => window.removeEventListener(CONTEXT_JUMP_EVENT, navigate)
  }, [isMainSurface, sessionKey, finishRestore])

  // The turn, its process group and its result are now mounted. Clear the
  // request immediately so the reader can collapse any of them again.
  useLayoutEffect(() => {
    if (!contextJump) return
    setContextJump(null)
    if (contextJump.sessionKey !== sessionKey) return
    const container = scrollRef.current
    const { turnId, kind, key } = contextJump
    const attribute = kind === 'tool' || kind === 'bash' ? 'data-tool-id' : 'data-search-chunk'
    const node = container?.querySelector<HTMLElement>(
      `[data-turn="${CSS.escape(turnId)}"] [${attribute}="${CSS.escape(key)}"]`
    )
    if (!node || !container) {
      showToast('This message is unavailable in the current conversation.')
      return
    }
    placeReadingTarget(container, node, 'instant')
    flashTurn(node)
  }, [contextJump, sessionKey, flashTurn, placeReadingTarget, showToast])

  useLayoutEffect(() => () => {
    activeSearchMarkRef.current?.classList.remove('thread-search-current')
    activeSearchMarkRef.current = null
  }, [query, sessionKey])

  // A query belongs to the conversation it was typed in. Clearing it here
  // keeps a jump highlight from following the reader into the next one; the
  // jump effect below sets it again when the hit lands.
  const previousSession = useRef(sessionKey)
  useEffect(() => {
    if (previousSession.current === sessionKey) return
    previousSession.current = sessionKey
    setQuery('')
    setSearchResultsOpen(false)
    pendingTurnJumpRef.current = null
    pendingJumpTargetRef.current = null
    activeRevealsRef.current.clear()
    revealGraceRef.current = false
    if (revealGraceFrameRef.current !== 0) {
      cancelAnimationFrame(revealGraceFrameRef.current)
      revealGraceFrameRef.current = 0
    }
  }, [sessionKey])

  useEffect(() => {
    const activeReveals = activeRevealsRef.current
    return () => {
      activeReveals.clear()
      revealGraceRef.current = false
      if (revealGraceFrameRef.current !== 0) {
        cancelAnimationFrame(revealGraceFrameRef.current)
        revealGraceFrameRef.current = 0
      }
    }
  }, [])

  // A jump request is raised by the Main conversation list, so only the Main
  // transcript consumes it — a side thread that took it would clear a request
  // the reader aimed at the conversation next to it.
  useEffect(() => {
    if (!isMainSurface) return
    if (!pendingJump || pendingJump.file !== sessionKey) return
    if (items.length === 0) return

    const conversation = items.filter(
      (item): item is UserItem | AssistantItem => item.kind === 'user' || item.kind === 'assistant'
    )
    const snippet = normalizeSearchText(pendingJump.snippet)
    const target = conversation.find(
      (item) =>
        item.kind === pendingJump.role &&
        normalizeSearchText(searchTextForMessage(item)).includes(snippet)
    )
    // Session files keep every branch, but the thread only displays the active
    // one. Match the hit's surrounding text so an ordinal from another branch
    // cannot send the reader to an unrelated message with the same query.
    const turnId = target
      ? turns.find(
          (turn) =>
            turn.user?.id === target.id ||
            turn.steers.some((steer) => steer.id === target.id) ||
            turn.assistants.some((assistant) => assistant.id === target.id)
        )?.id
      : undefined
    if (!turnId && pendingJump.query.trim()) {
      showToast("This search result isn't visible in the current conversation.")
    }

    const turnIndex = turnId ? turns.findIndex((turn) => turn.id === turnId) : -1
    const hidden = turnIndex >= 0 && turnIndex < firstVisibleTurn
    const node = turnId && !hidden
      ? scrollRef.current?.querySelector<HTMLElement>(`[data-turn="${turnId}"]`)
      : null
    // The words of the hit stay marked and the search bar opens on them, so
    // it is obvious why this turn was picked and the reader can walk the rest
    // of the hits from here.
    if (pendingJump.query.trim()) {
      const localHits = buildSearchSnapshot(turns, pendingJump.query, workspacePath, sessionKey, null).hits
      const targetHitIndex = target
        ? localHits.findIndex((hit) => hit.messageId === target.id)
        : -1
      if (query === pendingJump.query) {
        jumpHitIndexRef.current = null
        searchJumpedRef.current = Boolean(turnId)
        setHitIndex(Math.max(0, targetHitIndex))
      } else {
        jumpHitIndexRef.current = targetHitIndex >= 0 ? targetHitIndex : null
      }
      const targetHit = localHits[targetHitIndex]
      pendingJumpTargetRef.current = turnId && target
        ? {
            target: targetHit ?? {
              turnId,
              messageId: target.id,
              source: target.kind === 'user' ? 'You' : 'Pi',
              occurrence: 0
            },
            query: pendingJump.query
          }
        : null
      if (hidden) expandHistory()
      setQuery(pendingJump.query)
      setSearchResultsOpen(false)
      setSearchOpen(true)
    } else if (node) {
      stickRef.current = false
      setAtBottom(false)
      node.scrollIntoView({ block: 'center', behavior: scrollBehavior() })
      node.classList.remove('turn--flash')
      // Force a reflow so the animation runs again when the same turn is
      // picked twice in a row.
      void node.offsetWidth
      node.classList.add('turn--flash')
      window.setTimeout(() => node.classList.remove('turn--flash'), 1600)
    } else if (turnId && hidden) {
      pendingTurnJumpRef.current = { turnId, align: 'center' }
      expandHistory()
    }
    consumeJump()
  }, [pendingJump, isMainSurface, expandHistory, items, turns, firstVisibleTurn, sessionKey, workspacePath, query, consumeJump, showToast])

  useEffect(() => {
    const jump = pendingJumpTargetRef.current
    if (!jump || !searchOpen || query !== jump.query || deferredSearchQuery !== jump.query) return
    if (placeSearchHit(jump.target)) pendingJumpTargetRef.current = null
  }, [pendingJump, query, deferredSearchQuery, searchOpen, turns, firstVisibleTurn, placeSearchHit])

  // One chevron at a time. The way to the latest is what a reader who has
  // scrolled away is looking for; the way to the top replaces it only once
  // there is nothing below to return to. Both at once (anywhere in the middle
  // of a long conversation) read as a pair of arrows with no hierarchy.
  const showJumpBottom = !atBottom
  const showJumpTop = !showJumpBottom && !atTop

  return (
    <div className="thread-frame">
    {sessionTurns.length > 1 ? (
      <TrackedSessionRail
        key={clientKey}
        turns={sessionTurns}
        activeTurn={lastSessionTurn!}
        atBottom={atBottom}
        lastSessionTurnId={lastSessionTurnId}
        scrolledTurnStore={scrolledTurnStore}
        onSelect={jumpToTurnTop}
      />
    ) : null}
    <div
      className="thread"
      ref={scrollRef}
      role="region"
      aria-label={t('Conversation')}
      tabIndex={0}
    >
      {searchOpen ? (
        <div className="thread-search">
          <div className="thread-search__bar">
            <Search size={13} />
            <input
              ref={searchInputRef}
              value={query}
              maxLength={MAX_SEARCH_QUERY_LENGTH}
              placeholder={t('Search this conversation')}
              aria-label={t('Search this conversation')}
              autoFocus
              onChange={(event) => {
                pendingJumpTargetRef.current = null
                setQuery(event.target.value)
              }}
              onKeyDown={(event) => {
                // A composing IME uses Enter to commit its candidate; jumping to
                // a hit here would move the view while the reader is typing.
                if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                if (event.key === 'Enter') {
                  event.preventDefault()
                  stepHit(event.shiftKey ? -1 : 1)
                }
                if (event.key === 'Escape') {
                  event.preventDefault()
                  closeSearch()
                }
              }}
            />
            <span
              className="thread-search__count"
              role="status"
              aria-live="polite"
              aria-atomic="true"
            >
              {query.trim()
                ? hits.length
                  ? `${hitIndex + 1} ${t('of')} ${hits.length}`
                  : t('no results')
                : ''}
            </span>
            <button
              type="button"
              className="icon-btn thread-search__previous"
              title={t('Previous match (Shift+Enter)')}
              aria-label={t('Previous match (Shift+Enter)')}
              disabled={hits.length === 0}
              onClick={() => stepHit(-1)}
            >
              <ChevronUp size={14} />
            </button>
            <button
              type="button"
              className="icon-btn thread-search__next"
              title={t('Next match (Enter)')}
              aria-label={t('Next match (Enter)')}
              disabled={hits.length === 0}
              onClick={() => stepHit(1)}
            >
              <ChevronDown size={14} />
            </button>
            <button
              type="button"
              className="icon-btn thread-search__toggle"
              title={t(searchResultsOpen ? 'Hide search results' : 'Show search results')}
              aria-label={t(searchResultsOpen ? 'Hide search results' : 'Show search results')}
              aria-expanded={searchResultsOpen}
              aria-controls={searchResultsOpen && hits.length > 0 ? searchResultsId : undefined}
              disabled={hits.length === 0}
              onClick={() => setSearchResultsOpen((open) => !open)}
            >
              <List size={14} />
            </button>
            <button
              type="button"
              className="icon-btn"
              title={t('Close search')}
              aria-label={t('Close search')}
              onClick={closeSearch}
            >
              <X size={13} />
            </button>
          </div>

          {searchResultsOpen && hits.length > 0 ? (
            <div className="thread-search__results" id={searchResultsId}>
              {hits.map((hit, index) => {
                const [before, match, after] = splitSnippet(hit.snippet, query)
                return (
                  <button
                    key={hit.key}
                    type="button"
                    className="thread-search__hit"
                    data-active={index === hitIndex}
                    aria-current={index === hitIndex ? 'location' : undefined}
                    onClick={() => {
                      searchJumpedRef.current = true
                      setHitIndex(index)
                      jumpToHit(hit)
                    }}
                  >
                    <span className="thread-search__source">{t(hit.source)}</span>
                    <span className="thread-search__snippet">
                      {before}
                      <mark>{match}</mark>
                      {after}
                    </span>
                  </button>
                )
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      <ThreadRevealContext.Provider value={revealController}>
      <div
        className="thread__inner"
        ref={innerRef}
        data-restoring={restoreEdge > 0 || undefined}
        data-history-collapsed={historyCollapsed}
        data-history-loading={historyLoading && items.length === 0 ? 'true' : undefined}
      >
        {historyLoading && items.length === 0 ? (
          <div className="thread__loading" role="status" aria-live="polite">
            <span className="spinner" aria-hidden="true" />
            {t('Loading conversation history…')}
          </div>
        ) : null}

        {historyCollapsed ? (
          <div className="thread__history" aria-busy={loadingAllHistory || undefined}>
            <button
              type="button"
              aria-expanded={false}
              aria-label={t(`Up ${hiddenMessageCount} messages`)}
              onClick={revealOlderHistory}
              disabled={loadingAllHistory}
            >
              <span>{t(`Up ${hiddenMessageCount} messages`)}</span>
              <ChevronRight size={15} strokeWidth={1.6} />
            </button>
            <button
              type="button"
              className="thread__history-all"
              onClick={loadAllHistory}
              disabled={loadingAllHistory}
            >
              {loadingAllHistory ? t('Loading…') : t('Load all')}
            </button>
          </div>
        ) : null}
        <ThreadEnvStoreProvider
          threadKey={sessionKey}
          workspacePath={workspacePath}
          surface={surface}
        >
          {visibleTurns.map((turn, index) => {
            const turnIndex = firstVisibleTurn + index
            const userId = turn.user?.id
            const replyId = turn.assistants.at(-1)?.id
            const userOrdinal = turn.user ? visibleUserOrdinal++ : undefined
            const roundOrdinal = turn.roundBreak ? visibleRoundOrdinal++ : undefined
            if (restoreEdge && index >= restoreEdge && index < visibleTurns.length - restoreEdge) {
              // Match the off-screen size Chromium already uses for a settled turn.
              return <div key={`restoring:${turn.id}`} className="thread__restoring" aria-hidden="true" />
            }
            const isLastTurn = turnIndex === turns.length - 1
            const turnSearchMatch = Boolean(foldQuery) && matchesTurn(turn, workspacePath, foldQuery)
            // Scope SearchContext per turn so non-matching turns keep `''` and
            // skip re-rendering their Markdown/ProcessTrail/ToolGroup subtrees.
            const turnSearchQuery =
              turnSearchMatch || (Boolean(foldQuery) && matchesTurnThinking(turn, foldQuery))
                ? deferredSearchQuery
                : ''
            const copiedUserId =
              copied && (copied === userId || turn.steers.some((steer) => steer.id === copied))
                ? copied
                : null
            const turnContextReveal =
              contextJump?.sessionKey === sessionKey && contextJump.turnId === turn.id
                ? contextJump
                : null
            return (
              <ThreadTurnSlot
                key={`${clientKey}:${turn.id}`}
                turn={turn}
                searchMatch={turnSearchMatch}
                searchQuery={turnSearchQuery}
                contextReveal={turnContextReveal}
                threadKey={sessionKey}
                models={models}
                t={t}
                onCopy={copy}
                copiedUserId={copiedUserId}
                replyCopied={Boolean(replyId && copied === replyId)}
                onEdit={isMainSurface && activeSessionFile ? beginMessageEdit : undefined}
                onFork={isMainSurface && activeSessionFile ? forkFromMessage : undefined}
                onForkAnswer={isMainSurface && activeSessionFile ? forkAfterAnswer : undefined}
                nextUser={nextPromptAfterTurn?.[turnIndex]}
                onCancelEdit={cancelMessageEdit}
                onSubmitEdit={submitEditedMessage}
                editing={Boolean(turn.user && editingUserId === turn.user.id)}
                run={run}
                runDurationMs={
                  turn.user
                    ? userTimingDuration(
                      runDurationsMs,
                      turn.user.timestamp,
                      userOrdinal,
                      userTimestampCounts.get(turn.user.timestamp) ?? 0
                    )
                    : turn.roundBreak
                      ? roundTimingDuration(
                        runDurationsMs,
                        turn.roundBreak.timestamp,
                        roundOrdinal,
                        roundTimestampCounts.get(turn.roundBreak.timestamp) ?? 0
                      )
                      : undefined
                }
                goalRound={slice.agentMode === 'goal'}
                isLastTurn={isLastTurn}
                showWaitStatus={isLastTurn && transport === 'connected' && !retry && !cwdWait}
                statusRow={
                  isLastTurn && runOpen && runWorksInTurn(run, turn) ? (
                    <RunStatusRow
                      run={run}
                      transport={transport}
                      retry={retry}
                      onStopRetry={stop}
                      activity={activity}
                      cwdWait={cwdWait}
                      showElapsed={!liveRunSummaryInTurn}
                      hideRoutineStatus={liveRunSummaryInTurn}
                    />
                  ) : undefined
                }
              />
            )
          })}
        </ThreadEnvStoreProvider>

        {runOpen && !liveStatusInTurn ? (
          <RunStatusRow
            run={run}
            transport={transport}
            retry={retry}
            onStopRetry={stop}
            activity={activity}
            cwdWait={cwdWait}
            showElapsed={!liveRunSummaryInTurn}
            hideRoutineStatus={liveRunSummaryInTurn}
          />
        ) : null}

        {/* A finished goal closes the conversation it belonged to. */}
        <GoalCompleteRow />

        {error ? (
          <ThreadErrorBanner
            message={error}
            // A settled run is the other way an error is left on screen with no
            // run to stop: a crash that revived, then settled, leaves its
            // message on an otherwise idle conversation, so retry stays offered.
            onRetry={
              slice.status.phase !== 'ready' || transport === 'disconnected' || run.settled
                ? retryThreadSession
                : undefined
            }
            retrying={slice.status.phase === 'starting'}
            onDismiss={dismissThreadError}
          />
        ) : null}
      </div>
      </ThreadRevealContext.Provider>

    </div>
      {showJumpTop || showJumpBottom ? (
        <div className="scroll-jumps">
          {showJumpTop ? (
            <button
              type="button"
              className="scroll-jump"
              onClick={scrollToTop}
              title={t('Scroll to the top')}
              aria-label={t('Scroll to the top')}
            >
              <ArrowUp className="scroll-jump__arrow" size={15} aria-hidden="true" />
            </button>
          ) : null}
          {showJumpBottom ? (
            <button
              type="button"
              className="scroll-jump"
              data-running={runOpen || undefined}
              data-new-output={hasNewOutput || undefined}
              onClick={scrollToBottom}
              title={hasNewOutput ? t('Scroll to new output') : t('Scroll to the latest')}
              aria-label={hasNewOutput ? t('Scroll to new output') : t('Scroll to the latest')}
            >
              {hasNewOutput ? (
                <>
                  <span className="scroll-jump__dot" aria-hidden="true" />
                  <span className="scroll-jump__label">{t('New output')}</span>
                  <ArrowDown className="scroll-jump__arrow" size={14} aria-hidden="true" />
                </>
              ) : (
                <>
                  {runOpen ? <Ellipsis className="scroll-jump__activity" size={15} aria-hidden="true" /> : null}
                  <ArrowDown className="scroll-jump__arrow" size={15} aria-hidden="true" />
                </>
              )}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
})

interface ThreadTurnViewProps {
  turn: Turn
  searchMatch: boolean
  threadKey: string
  models: ModelInfo[]
  t: (text: string) => string
  onCopy: (id: string, text: string) => void
  copiedUserId: string | null
  /** The reply's own copy control has just answered for this turn. */
  replyCopied: boolean
  onEdit?: (item: UserItem) => void
  /** Fork before this turn's prompt, with the prompt back in the box. */
  onFork?: (item: UserItem) => void
  /** Fork after this turn's answer, before the prompt that followed it. */
  onForkAnswer?: (nextPrompt?: UserItem) => void
  /** The next turn's prompt (the fork anchor), when there is one. */
  nextUser?: UserItem
  /** Leave the in-place editor without touching the conversation. */
  onCancelEdit?: () => void
  /** Send the edited prompt again, on the session it belongs to. */
  onSubmitEdit?: (item: UserItem, text: string) => void | Promise<unknown>
  /** This turn's prompt is being edited in place. */
  editing: boolean
  run: RunState
  runDurationMs?: number
  /** Whether this turn is a Goal Mode round. */
  goalRound: boolean
  /** The turn that is last in the conversation, where a run summary belongs. */
  isLastTurn: boolean
  showWaitStatus: boolean
  statusRow?: ReactNode
}

function sameReferences<T>(left: T[], right: T[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

/**
 * The elapsed time of a finished turn that has no live client sample.
 *
 * A conversation reopened from disk has no run state, and older client timing
 * records were dropped when they moved to a monotonic clock. Pi still records
 * a timestamp on every message and the generation duration on each answer, so
 * the end of the final answer can be reconstructed from the transcript: the
 * summary then says "Worked for 32m 3s" instead of only "Finished".
 */
function turnElapsedMs(turn: Turn): number | undefined {
  const start = turn.roundBreak?.timestamp ?? turn.user?.timestamp
  if (start !== undefined) {
    let end = start
    for (const assistant of turn.assistants) {
      const finished = assistant.timestamp + (assistant.durationMs ?? 0)
      if (finished > end) end = finished
    }
    for (const tool of turn.tools) {
      const finished = tool.finishedAt ?? tool.timestamp
      if (finished > end) end = finished
    }
    if (end > start) return end - start
  }
  // Timestamps can fail to span the turn (a replay whose clocks do not line
  // up). The durations Pi stored on the answers and tools are still the time
  // the turn spent working, and "Finished" with no number is the bug.
  let worked = 0
  for (const assistant of turn.assistants) {
    if (typeof assistant.durationMs === 'number' && assistant.durationMs > 0) worked += assistant.durationMs
  }
  for (const tool of turn.tools) {
    if (typeof tool.durationMs === 'number' && tool.durationMs > 0) worked += tool.durationMs
  }
  return worked > 0 ? worked : undefined
}

function sameTurnContent(left: Turn, right: Turn): boolean {
  return (
    left.id === right.id &&
    left.user === right.user &&
    left.roundBreak === right.roundBreak &&
    sameReferences(left.steers, right.steers) &&
    sameReferences(left.assistants, right.assistants) &&
    sameReferences(left.tools, right.tools) &&
    sameReferences(left.notices, right.notices) &&
    sameReferences(left.bash, right.bash)
  )
}

function equalThreadTurnViewProps(
  previous: ThreadTurnViewProps,
  next: ThreadTurnViewProps
): boolean {
  if (previous.isLastTurn !== next.isLastTurn || previous.searchMatch !== next.searchMatch) return false
  if (
    next.isLastTurn &&
    (previous.run !== next.run || previous.statusRow !== next.statusRow || previous.showWaitStatus !== next.showWaitStatus || previous.goalRound !== next.goalRound)
  ) return false

  return (
    sameTurnContent(previous.turn, next.turn) &&
    previous.threadKey === next.threadKey &&
    previous.models === next.models &&
    previous.t === next.t &&
    previous.onCopy === next.onCopy &&
    previous.copiedUserId === next.copiedUserId &&
    previous.replyCopied === next.replyCopied &&
    previous.onEdit === next.onEdit &&
    previous.onFork === next.onFork &&
    previous.onForkAnswer === next.onForkAnswer &&
    previous.nextUser === next.nextUser &&
    previous.onCancelEdit === next.onCancelEdit &&
    previous.onSubmitEdit === next.onSubmitEdit &&
    previous.editing === next.editing &&
    previous.runDurationMs === next.runDurationMs
  )
}

interface ThreadTurnSlotProps extends ThreadTurnViewProps {
  searchQuery: string
  contextReveal: (ContextDestination & { sessionKey: string }) | null
}

function equalThreadTurnSlotProps(
  previous: ThreadTurnSlotProps,
  next: ThreadTurnSlotProps
): boolean {
  return (
    previous.searchQuery === next.searchQuery &&
    previous.contextReveal === next.contextReveal &&
    equalThreadTurnViewProps(previous, next)
  )
}

const ThreadTurnSlot = memo(function ThreadTurnSlot({
  searchQuery,
  contextReveal,
  ...viewProps
}: ThreadTurnSlotProps) {
  let content: ReactNode = <ThreadTurnView {...viewProps} />
  if (contextReveal) {
    content = <ContextReveal.Provider value={contextReveal}>{content}</ContextReveal.Provider>
  }
  if (searchQuery) {
    content = <SearchContext.Provider value={searchQuery}>{content}</SearchContext.Provider>
  }
  return <ErrorBoundary scope="turn">{content}</ErrorBoundary>
}, equalThreadTurnSlotProps)

const ThreadTurnView = memo(function ThreadTurnView({
  turn,
  searchMatch,
  threadKey,
  models,
  t,
  onCopy,
  copiedUserId,
  replyCopied,
  onEdit,
  onFork,
  onForkAnswer,
  nextUser,
  onCancelEdit,
  onSubmitEdit,
  editing,
  run,
  runDurationMs,
  goalRound,
  isLastTurn,
  showWaitStatus,
  statusRow
}: ThreadTurnViewProps) {
  const toolMap = useMemo(
    () => new Map(turn.tools.map((tool) => [tool.toolCallId, tool])),
    [turn.tools]
  )
  const orphanTools = orphanToolsForTurn(turn)
  const lastAssistant = turn.assistants.at(-1)
  // The live run is this turn's only when its prompt (or Goal round) is here.
  // `agent_start` mints the id before Pi echoes that prompt, so a last-test
  // alone made the previous answer live for the whole cold-start gap.
  const runIsThisTurns = runWorksInTurn(run, turn)
  const liveOutcome = isLastTurn && runIsThisTurns && isLiveRunSummary(run)
  const recordedOutcome = lastAssistant?.stopReason === 'stop'
    ? 'completed'
    : lastAssistant?.stopReason === 'error'
      ? 'failed'
      : lastAssistant?.stopReason === 'aborted'
        ? 'aborted'
        : undefined
  // A live run carries its own monotonic duration. Once it has settled — or
  // when the turn comes from a reopened session — fall back to the duration
  // the transcript itself can prove.
  const settledDurationMs = runDurationMs ?? turnElapsedMs(turn)
  const settledOutcome = useMemo<RunState | undefined>(
    () =>
      settledDurationMs !== undefined || recordedOutcome
        ? {
            phase: 'idle',
            turns: 0,
            settled: true,
            outcome: recordedOutcome ?? 'completed',
            durationMs: settledDurationMs
          }
        : undefined,
    [recordedOutcome, settledDurationMs]
  )
  const outcome: RunState | undefined =
    liveOutcome
      ? run
      : isLastTurn && runIsThisTurns && run.settled && run.outcome
        ? { ...run, durationMs: run.durationMs ?? settledDurationMs }
        : settledOutcome
  // The live tail, decided before the footer: a settled answer keeps its
  // model/token/copy/fork footer unless *this turn* is the one still being
  // written. Keying the footer on "last turn and the run is open" hid it from
  // the previous answer for the whole cold-start gap, because the new prompt
  // had not opened its turn yet.
  const liveTail = isLastTurn && runIsThisTurns && !run.settled
  const replySettled = lastAssistant && !lastAssistant.streaming && (!isLastTurn || !liveTail)
  const showResponseActions = replySettled && lastAssistant.stopReason !== 'error'
  const turnUsage = useMemo(() => showResponseActions ? usageForTurn(turn) : undefined, [showResponseActions, turn])
  // Recomputed, not latched: a turn that was live while the reader briefly
  // switched to Goal Mode must not settle as an "Elapsed" goal round.
  const effectiveGoalRound = isGoalTurn(turn) || (liveTail && goalRound)
  const { autoFoldProcess, language, workspacePath } = useThreadEnv()
  const clockLanguage = language === 'zh-CN' ? 'zh-CN' : 'en'
  const processId = `turn-${turn.id}`
  const [manualProcessOpen, setManualProcessOpen] = useConversationValue(
    `${threadKey}\0${processId}`,
    () => readProcessOpen(threadKey, processId)
  )
  const failed = outcome?.outcome === 'failed'
  // A settled turn is a summary plus its answer: with auto-fold on, the tool
  // rows, commentary and thinking are one fold behind the run summary, so the
  // reading surface shows what the agent said rather than everything it did.
  // The reader's own toggle wins over the default, and a live turn is always
  // open (hiding it would hide the only sign of progress).
  const hasThinking = turn.assistants.some((assistant) =>
    assistant.blocks.some((block) => block.type === 'thinking' && !block.redacted && block.text.trim())
  )
  const jump = useContext(ContextReveal)
  const reveal = jump?.kind === 'tool' || jump?.commentary === true
  useRevealDisclosure(reveal, setManualProcessOpen, threadKey, processId, 'process')
  const processOpen = reveal || searchMatch || (manualProcessOpen ?? !autoFoldProcess)
  const toggleProcess = () => {
    const next = !processOpen
    setManualProcessOpen(next)
    writeProcessOpen(threadKey, processId, next)
  }
  const processVisible = liveTail || !outcome || outcome.outcome === 'aborted' || processOpen
  // The closing card is not painted while the run is live, so there is no
  // reason to build every file diff on every streamed pixel.
  const turnChanges = useMemo(
    () => (liveTail ? [] : collectChanges(turn.tools)),
    [liveTail, turn.tools]
  )
  // The same rule as the change card: nothing produced is counted while the
  // run is still working, and a settled turn keeps its card. An artifact is a
  // document or a picture the run produced — not a source file it wrote, which
  // the change card already lists.
  const turnArtifacts = useMemo(
    () => (liveTail ? [] : artifactsOfTurn(turn.tools, workspacePath)),
    [liveTail, turn.tools, workspacePath]
  )
  const assistantErrorText = lastAssistant?.stopReason === 'error' &&
    !(isLastTurn && runIsThisTurns &&
      (run.outcome === 'aborted' || (!run.settled && isRateLimitError(lastAssistant.error))))
    ? lastAssistant.error?.trim()
    : undefined
  // A runtime notice may be the only reason recorded for a failed run.
  const failureNotice = failed && !assistantErrorText
    ? turn.notices.findLast((notice) =>
        notice.level === 'error' &&
        notice.status !== 'compacting' &&
        notice.status !== 'retrying' &&
        notice.text.trim()
      )
    : undefined
  const processNotices = useMemo(
    () => turn.notices.filter((notice) => {
      if (notice === failureNotice || !notice.text.trim()) return false
      if (notice.status === 'compacting' || (!liveTail && notice.status === 'retrying')) return false
      return !(assistantErrorText && notice.level === 'error' && notice.text.includes(assistantErrorText))
    }),
    [turn.notices, failureNotice, liveTail, assistantErrorText]
  )
  // A generated picture is the answer, not a step of the process: it is drawn
  // on the reading column by `AssistantMessage`, so it neither warrants the
  // fold's chevron nor appears in the caption that says what the fold holds.
  const processTools = turn.tools.filter((tool) => tool.toolName !== 'generate_image')
  const hasProcess = processTools.length > 0 || processNotices.length > 0 || hasThinking
  /**
   * Whether the reader already sees something from this turn.
   *
   * "Waiting for model response" describes a request that has produced nothing
   * yet — the label is the only thing on screen, so it tells the reader why the
   * silence is expected. Once the answer has text, thinking, a tool row or
   * shell output, that content *is* the progress: a later wait for the next
   * block (after a tool, say) must not put the label back on top of an answer
   * that is already readable. Codex draws the line the same way.
   */
  const turnHasOutput =
    turn.bash.length > 0 ||
    turn.tools.length > 0 ||
    turn.assistants.some((assistant) => assistant.blocks.length > 0)
  const assistantErrorMessage = assistantErrorText
    ? isRateLimitError(assistantErrorText)
      ? t('Model rate limit reached. Try again later.')
      : assistantErrorText
    : ''
  const genericFailureMessage = t(
    hasProcess ? 'This run failed. See the execution record for details.' : 'This run failed.'
  )
  const failureDetails = failureNotice ? (
    <ErrorNotice message={t(failureNotice.text)} title={t(failureNotice.text)} />
  ) : assistantErrorText ? (
    <ErrorNotice title={lastAssistant?.error} message={assistantErrorMessage} />
  ) : failed ? (
    <ErrorNotice message={genericFailureMessage} />
  ) : null
  /**
   * The turn's run head: summary, failure reason and folded caption.
   *
   * It is a row of the answer, not a sibling of the prompt, so it lands after
   * the reader's messages that arrived before the response (the prompt and any
   * leading interjection) and before the agent's first visible row: the reader
   * reads their own words first, then how long the run took and what it did.
   * The elapsed reading still describes the whole run — the prompt, every
   * interjection and the answer. The failure reason and the caption keep their
   * place directly under the summary; the caption's JSX is written to stay one
   * expression (ux-visual-wave2) and the summary's chevron owns the fold.
   */
  const renderSteer = useCallback(
    (item: UserItem) => (
      <UserMessage
        key={item.id}
        item={item}
        onCopy={onCopy}
        copied={copiedUserId === item.id ? item.id : null}
        onFork={onFork}
      />
    ),
    [onCopy, copiedUserId, onFork]
  )
  const turnHead = outcome ? (
    <div className="turn__head" key="turn-head">
      <RunSummary
        run={outcome}
        showWaitStatus={showWaitStatus && !turnHasOutput}
        foldable={hasProcess}
        open={processOpen}
        onToggle={toggleProcess}
        goalRound={effectiveGoalRound}
      />
      {failed ? failureDetails : null}
      {processTools.length > 0 && !processVisible ? <TurnActivity tools={processTools} /> : null}
    </div>
  ) : null

  return (
    <section
      className="turn"
      data-turn={turn.id}
      data-session-turn={turn.user ? '' : undefined}
      data-live={liveTail ? 'true' : undefined}
    >
      {turn.user ? (
        <UserMessage
          item={turn.user}
          onCopy={onCopy}
          copied={copiedUserId === turn.user.id ? turn.user.id : null}
          onEdit={onEdit}
          onFork={onFork}
          onCancelEdit={onCancelEdit}
          onSubmitEdit={onSubmitEdit}
          editing={editing}
        />
      ) : null}

      {turn.assistants.length > 0 ||
      turn.tools.length > 0 ||
      turn.notices.length > 0 ||
      turn.bash.length > 0 ||
      liveOutcome ||
      Boolean(outcome) ||
      Boolean(statusRow) ? (
        <div className="assistant">
          <div className="assistant__body">
            <AssistantMessage
              turn={turn}
              toolMap={toolMap}
              liveTail={liveTail}
              processOpen={processVisible}
              notices={processNotices}
              head={turnHead}
              // An interjection is the reader's own row inside this turn: Pi
              // delivers it to the running agent, so the turn keeps the run's
              // one clock and one usage reading and the bubble sits where it
              // landed. It is not the turn's prompt, so it carries no pencil
              // (editing it would rewind a branch the message never opened).
              renderSteer={renderSteer}
            />

            {turn.bash.map((item) => (
              <BashCard key={item.id} item={item} />
            ))}

            {orphanTools.length > 0 && processVisible ? (
              <ProcessTrail key="process-orphans" tools={orphanTools} live={liveTail} />
            ) : null}

            {turnArtifacts.length > 0 && !liveTail ? (
              <TurnArtifacts files={turnArtifacts} />
            ) : null}

            {turnChanges.length > 0 && !liveTail ? (
              <FileChangeSummary
                changes={turnChanges}
                tools={turn.tools}
                onReview={openChangesInspector}
              />
            ) : null}

            {!failed ? failureDetails : null}

            {statusRow}

            {showResponseActions ? (
              <div className="assistant__response-actions">
                <div className="assistant__footer">
                  {lastAssistant.model ? modelName(models, lastAssistant.model) : null}
                  {turnUsage ? (
                    <Popover
                      placement="top"
                      align="left"
                      width={250}
                      className="usage-popover"
                      renderTrigger={({ open, toggle }) => (
                        <button
                          type="button"
                          className="assistant__usage"
                          data-active={open || undefined}
                          aria-expanded={open}
                          onClick={toggle}
                          aria-label={t('Turn usage')}
                        >
                          {formatTokens(turnUsage.totalTokens)} {t('tokens')}
                        </button>
                      )}
                    >
                      {() => {
                        const usage = turnUsage
                        const cost = usage?.cost?.total
                        // Cache reads are measured against every prompt token:
                        // fresh input, cache reads and cache writes — the same
                        // base session-metrics.ts uses for the session reading.
                        const hitBase =
                          (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0) -
                          (usage?.unknownCacheInput ?? 0)
                        const cacheHit = hitBase > 0
                          ? `${(((usage?.cacheRead ?? 0) / hitBase) * 100).toFixed(1)}%`
                          : usage?.unknownCacheInput ? t('Unknown') : null
                        const model = lastAssistant.model
                          ? modelName(models, lastAssistant.model)
                          : ''
                        return (
                          <div className="usage-popover__body">
                            <div className="usage-panel">
                              <div className="usage-panel__rows" role="group" aria-label={t('Turn usage')}>
                                <div className="usage-panel__row usage-panel__row--strong">
                                  <span className="usage-panel__title">
                                    <Database size={14} aria-hidden="true" />
                                    {t('Turn usage')}
                                  </span>
                                  <span>
                                    <strong>{usage ? formatNumber(usage.totalTokens) : '—'}</strong> {t('tok')}
                                  </span>
                                </div>
                                {model ? (
                                  <div className="usage-panel__row">
                                    <span>{t('Provider / model')}</span>
                                    <span className="usage-panel__route" title={model}>{model}</span>
                                  </div>
                                ) : null}
                                {cacheHit ? (
                                  <div className="usage-panel__row">
                                    <span>{t('Cache hit')}</span>
                                    <span>{cacheHit}</span>
                                  </div>
                                ) : null}
                                <div className="usage-panel__row">
                                  <span>{usage?.unknownCacheInput ? t('Input tokens') : t('Uncached input')}</span>
                                  <span>{formatExactTokens(usage?.input)}</span>
                                </div>
                                <div className="usage-panel__row">
                                  <span>{t('Cache read')}</span>
                                  <span>{usage?.unknownCacheInput && !hitBase ? t('Unknown') : formatExactTokens(usage?.cacheRead)}</span>
                                </div>
                                {usage?.cacheWrite ? (
                                  <div className="usage-panel__row">
                                    <span>{t('Cache write')}</span>
                                    <span>{formatExactTokens(usage.cacheWrite)}</span>
                                  </div>
                                ) : null}
                                <div className="usage-panel__row">
                                  <span>{t('Output')}</span>
                                  <span>{formatExactTokens(usage?.output)}</span>
                                </div>
                                {cost ? (
                                  <div className="usage-panel__row">
                                    <span>{t('Cost')}</span>
                                    <span>{formatCost(cost)}</span>
                                  </div>
                                ) : !usage.cost ? (
                                  <div
                                    className="usage-panel__row"
                                    title={t('Not all model requests reported cost.')}
                                  >
                                    <span>{t('Cost')}</span>
                                    <span>—</span>
                                  </div>
                                ) : null}
                              </div>
                            </div>
                          </div>
                        )
                      }}
                    </Popover>
                  ) : (
                    <span
                      className="assistant__usage"
                      title={t('Not all model requests reported token usage.')}
                    >
                      — {t('tokens')}
                    </span>
                  )}
                  {formatClock(lastAssistant.timestamp, undefined, clockLanguage)}
                </div>
                {hasReplyText(turn) ? (
                  <>
                    {onForkAnswer && (nextUser || isLastTurn) ? (
                      <button
                        type="button"
                        className="assistant__fork"
                        onClick={() => onForkAnswer(nextUser)}
                        aria-label={t('Fork from this answer')}
                      >
                        <GitFork size={13} aria-hidden="true" />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="assistant__copy"
                      onClick={() => onCopy(lastAssistant.id, replyMarkdownOf(turn))}
                      aria-label={t(replyCopied ? 'Copied' : 'Copy this answer')}
                    >
                      {replyCopied ? (
                        <Check size={13} aria-hidden="true" />
                      ) : (
                        <Copy size={13} aria-hidden="true" />
                      )}
                    </button>
                  </>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  )
}, equalThreadTurnViewProps)
