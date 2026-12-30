import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type { RefObject, TouchEvent as ReactTouchEvent } from 'react'
import { AlertCircle, ChevronDown, ChevronRight, Folder } from 'lucide-react'
import { Composer } from '../components/Composer'
import { ConversationDrawer } from '../components/ConversationDrawer'
import {
  formatModelLabel,
  formatThinkingLabel,
  RemoteMachinePill,
  resolveModelOption
} from '../components/RemoteMachinePill'
import {
  clearAttachments,
  draftImageLimit,
  loadAttachments,
  prepareAttachments,
  saveAttachments,
  type DraftImage
} from '../lib/attachments'
import { composeTarget } from '../lib/drawer'
import { useAppStore } from '../lib/store'

/* ------------------------------------------------------------------ *
 * Pull to refresh
 *
 * A phone list is refreshed by dragging it down, and this is the one
 * gesture in the app that has no button behind it. It lives here because
 * this file is its first reader and the file scope for this round is fixed:
 * `ProjectView` imports it rather than carrying a second copy. The home
 * screen itself is a composer now — the drawer carries its own refresh
 * button instead of a list to pull.
 *
 * Only a mostly vertical drag that starts with the list already at its top
 * claims the gesture — a sideways swipe and a drag that begins mid-list stay
 * the browser's. Touch events are passive in React, so the gesture does not
 * fight native scrolling; it just measures it and acts on release.
 * ------------------------------------------------------------------ */

const PULL_THRESHOLD = 64
const PULL_MAX = 96
const PULL_SLOP = 8
/** The indicator travels slower than the finger, so the pull feels weighted. */
const PULL_RESISTANCE = 0.65

export interface PullToRefresh {
  pull: number
  dragging: boolean
  ready: boolean
  refreshing: boolean
  onTouchStart: (event: ReactTouchEvent<HTMLDivElement>) => void
  onTouchMove: (event: ReactTouchEvent<HTMLDivElement>) => void
  onTouchEnd: () => void
  onTouchCancel: () => void
}

export function usePullToRefresh(
  ref: RefObject<HTMLDivElement | null>,
  onRefresh: () => Promise<void>,
  busy: boolean
): PullToRefresh {
  const [pull, setPull] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const gesture = useRef<{ x: number; y: number; claimed: boolean; distance: number } | null>(null)
  const busyRef = useRef(busy)
  const workingRef = useRef(refreshing)

  useEffect(() => {
    busyRef.current = busy
  }, [busy])

  useEffect(() => {
    workingRef.current = refreshing
  }, [refreshing])

  const reset = useCallback(() => {
    gesture.current = null
    setDragging(false)
    setPull(0)
  }, [])

  const onTouchStart = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      // A refresh already in flight owns the list until it settles: a second
      // release must not stack a second round of requests.
      if (workingRef.current) return
      // A second finger is a pinch, not a pull. Without this guard the pinch
      // re-enabled on the project page would paint the indicator and could
      // refresh the project on release.
      if (event.touches.length !== 1) {
        reset()
        return
      }
      const element = ref.current
      const touch = event.touches[0]
      if (!element || !touch || element.scrollTop > 0) return
      gesture.current = { x: touch.clientX, y: touch.clientY, claimed: false, distance: 0 }
    },
    [ref, reset]
  )

  const onTouchMove = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      const state = gesture.current
      if (event.touches.length !== 1) {
        reset()
        return
      }
      const touch = event.touches[0]
      if (!state || !touch) return
      const deltaX = touch.clientX - state.x
      const deltaY = touch.clientY - state.y
      if (!state.claimed) {
        // An upward drag is the list scrolling and a sideways one is a swipe:
        // neither is this gesture. Only a downward, mostly vertical drag at the
        // top of the list is claimed.
        if (deltaY < PULL_SLOP) {
          if (deltaY < 0 || Math.abs(deltaX) > PULL_SLOP) reset()
          return
        }
        if (Math.abs(deltaX) > Math.abs(deltaY)) {
          reset()
          return
        }
        state.claimed = true
        setDragging(true)
      }
      const element = ref.current
      if (!element || element.scrollTop > 0) {
        reset()
        return
      }
      state.distance = Math.min(PULL_MAX, deltaY * PULL_RESISTANCE)
      setPull(state.distance)
    },
    [ref, reset]
  )

  const onTouchEnd = useCallback(() => {
    const state = gesture.current
    gesture.current = null
    setDragging(false)
    setPull(0)
    if (!state || !state.claimed) return
    if (state.distance < PULL_THRESHOLD) return
    if (busyRef.current || workingRef.current) return
    setRefreshing(true)
    void Promise.resolve()
      .then(onRefresh)
      .catch(() => undefined)
      .finally(() => setRefreshing(false))
  }, [onRefresh])

  return {
    pull,
    dragging,
    ready: pull >= PULL_THRESHOLD,
    refreshing,
    onTouchStart,
    onTouchMove,
    onTouchEnd,
    onTouchCancel: reset
  }
}

/* ------------------------------------------------------------------ *
 * The home screen
 * ------------------------------------------------------------------ */

/**
 * Where a phone starts: the composer, and the desktop it will work on.
 *
 * The home used to be a grouped list of running work, recent conversations and
 * projects. That list made every arrival a reading exercise, and the one thing
 * a phone opens for — typing the next thing — was two taps away on a project
 * page. Now the screen is one composer, the machine it is paired with is named
 * above it (reachability, version, how this phone reached it and at what
 * address — all from `/api/status` and the page's own location), and the
 * library lives in the drawer behind the corner button: projects fold open to
 * their conversations, exactly as the desktop sidebar arranges them.
 *
 * What the list was good at is not lost: work in flight is still one line above
 * the composer (and the drawer marks every running or waiting row), and the
 * drawer's project head says how much is moving inside it.
 */
export function HomeView(): React.JSX.Element {
  const connection = useAppStore((state) => state.connection)
  const workspaces = useAppStore((state) => state.workspaces)
  const workspacesLoading = useAppStore((state) => state.workspacesLoading)
  const workspacesError = useAppStore((state) => state.workspacesError)
  const activity = useAppStore((state) => state.activity)
  const composeWorkspaceId = useAppStore((state) => state.composeWorkspaceId)
  const setComposeWorkspace = useAppStore((state) => state.setComposeWorkspace)
  const models = useAppStore((state) => state.models)
  const defaultModel = useAppStore((state) => state.defaultModel)
  const defaultThinkingLevel = useAppStore((state) => state.defaultThinkingLevel)
  const selectedModel = useAppStore((state) => state.selectedModel)
  const selectedThinkingLevel = useAppStore((state) => state.selectedThinkingLevel)
  const refreshHome = useAppStore((state) => state.refreshHome)
  const openConversation = useAppStore((state) => state.openConversation)
  const openSheet = useAppStore((state) => state.openSheet)
  const setDraft = useAppStore((state) => state.setDraft)
  const startConversation = useAppStore((state) => state.startConversation)

  const [drawerOpen, setDrawerOpen] = useState(false)
  const drawerButtonRef = useRef<HTMLButtonElement>(null)
  const drawerWasOpen = useRef(false)
  const [busy, setBusy] = useState(false)
  const [picking, setPicking] = useState(false)
  const [attachError, setAttachError] = useState('')

  const target = composeTarget(workspaces, composeWorkspaceId)
  const draftKey = target ? `new/${target.id}` : ''
  const draft = useAppStore((state) => (draftKey ? state.drafts[draftKey] ?? '' : ''))
  const startError = useAppStore((state) =>
    target ? state.startConversationErrors[target.id] ?? '' : ''
  )
  const [images, setImages] = useState<DraftImage[]>(() => (draftKey ? loadAttachments(draftKey) : []))
  const activeKeyRef = useRef(draftKey)
  const mountedRef = useRef(true)
  activeKeyRef.current = draftKey

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    // `boot()` already loads the account; this covers arriving from the pairing
    // screen or a cold cache with nothing on disk.
    const state = useAppStore.getState()
    if (state.workspaces.length === 0 && !state.workspacesLoading) void refreshHome()
  }, [refreshHome])

  useEffect(() => {
    setImages(draftKey ? loadAttachments(draftKey) : [])
    setAttachError('')
    setPicking(false)
    setBusy(false)
  }, [draftKey])

  // Closing the drawer without navigating hands the keyboard back to the
  // button that opened it. A first paint is not a close: `drawerWasOpen` is what
  // keeps the effect from focusing the button on arrival.
  useEffect(() => {
    if (drawerOpen) {
      drawerWasOpen.current = true
      return
    }
    if (!drawerWasOpen.current) return
    drawerWasOpen.current = false
    drawerButtonRef.current?.focus({ preventScroll: true })
  }, [drawerOpen])

  const runs = activity?.runs ?? []
  const waiting = runs.filter((run) => run.waitingForDesktop).length
  const firstLoad = workspacesLoading && workspaces.length === 0
  const online = connection === 'online'

  const effectiveModelKey = selectedModel ?? defaultModel
  const activeModel = resolveModelOption(effectiveModelKey, models)
  const effectiveThinking =
    selectedThinkingLevel !== 'default' ? selectedThinkingLevel : defaultThinkingLevel
  const modelLabel = formatModelLabel(effectiveModelKey, models)
  const thinkingLabel = formatThinkingLabel(effectiveThinking)
  const thinkingDisabled = activeModel ? !activeModel.reasoning : false

  const text = draft.trim()
  const canSend = Boolean(target) && text.length > 0 && !busy

  const addImages = async (files: File[]): Promise<void> => {
    const targetKey = draftKey
    if (!targetKey) return
    setPicking(true)
    setAttachError('')
    try {
      const room = draftImageLimit() - loadAttachments(targetKey).length
      const result = await prepareAttachments(files, room)
      if (result.images.length > 0) {
        const latest = loadAttachments(targetKey)
        const next = [...latest, ...result.images].slice(0, draftImageLimit())
        saveAttachments(targetKey, next)
        if (mountedRef.current && activeKeyRef.current === targetKey) setImages(next)
      }
      if (result.rejected > 0 && mountedRef.current && activeKeyRef.current === targetKey) {
        setAttachError(
          result.rejected === 1
            ? '有一张图片无法添加：格式不支持，或压缩后仍然太大。'
            : `${result.rejected} 张图片无法添加：格式不支持，或压缩后仍然太大。`
        )
      }
    } finally {
      if (mountedRef.current && activeKeyRef.current === targetKey) setPicking(false)
    }
  }

  const removeImage = (id: string): void => {
    if (!draftKey) return
    const next = loadAttachments(draftKey).filter((image) => image.id !== id)
    saveAttachments(draftKey, next)
    setImages(next)
  }

  const submit = async (): Promise<void> => {
    if (!target || !canSend) return
    const targetKey = draftKey
    const currentImages = loadAttachments(targetKey)
    setBusy(true)
    try {
      const sentIds = currentImages.map((image) => image.id).join(',')
      const outgoing = currentImages.map(({ data, mimeType }) => ({ data, mimeType }))
      // The store clears the draft and navigates to the new conversation, so
      // this view is usually unmounted before the request settles. A failed
      // send leaves the draft and its pictures where they were.
      const result = await startConversation(target.id, draft, outgoing)
      if (result !== null && loadAttachments(targetKey).map((image) => image.id).join(',') === sentIds) {
        clearAttachments(targetKey)
        if (mountedRef.current && activeKeyRef.current === targetKey) setImages([])
      }
    } finally {
      if (mountedRef.current && activeKeyRef.current === targetKey) setBusy(false)
    }
  }

  const newChatIn = (workspaceId: string): void => {
    setComposeWorkspace(workspaceId)
    setDrawerOpen(false)
    // The drawer is a modal dialog; the field takes the keyboard only once it
    // is really gone from the top layer.
    requestAnimationFrame(() => document.getElementById('remote-home-compose')?.focus())
  }

  const drawerLabel =
    waiting > 0
      ? `打开项目与对话列表，${waiting} 个对话在等你回答`
      : runs.length > 0
        ? `打开项目与对话列表，${runs.length} 个对话正在运行`
        : '打开项目与对话列表'

  return (
    <div className="m-home">
      <header className="m-home__top">
        <button
          ref={drawerButtonRef}
          type="button"
          className="m-home__corner"
          data-drawer-button
          aria-label={drawerLabel}
          aria-haspopup="dialog"
          onClick={() => setDrawerOpen(true)}
        >
          <svg
            width="20"
            height="20"
            viewBox="0 0 20 20"
            fill="none"
            aria-hidden="true"
          >
            <line x1="4" y1="7.25" x2="16" y2="7.25" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
            <line x1="4" y1="12.75" x2="16" y2="12.75" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
          </svg>
          {runs.length > 0 ? (
            <span className="m-home__badge" data-waiting={waiting > 0 ? 'true' : undefined} aria-hidden="true">
              {runs.length}
            </span>
          ) : null}
        </button>
      </header>

      <main className="m-home__hero">
        {target ? (
          <>
            <span className="m-home__emblem" aria-hidden="true">
              <svg width="46" height="46" viewBox="0 0 48 48" fill="none">
                <rect x="8" y="10" width="32" height="6.5" rx="3.25" fill="currentColor" />
                <rect x="13" y="12" width="6.5" height="26" rx="3.25" fill="currentColor" />
                <rect x="25.5" y="16" width="6" height="22" rx="3" fill="currentColor" />
                <circle cx="38" cy="34.5" r="3.5" fill="var(--m-accent)" />
              </svg>
            </span>
            <h1 className="m-home__greeting">有什么可以帮忙的</h1>
            {runs.length > 0 ? (
              <button
                type="button"
                className="m-home__runs"
                data-active-summary
                data-home-runs
                data-waiting={waiting > 0 ? 'true' : undefined}
                onClick={() => setDrawerOpen(true)}
              >
                <span className={waiting > 0 ? 'm-dot m-dot--wait' : 'm-dot m-dot--live'} aria-hidden="true" />
                <span className="m-home__runs-text">
                  {waiting > 0 ? `${waiting} 个对话在等你回答` : `${runs.length} 个对话正在运行`}
                </span>
                {waiting > 0 && runs.length > waiting ? (
                  <span className="m-home__runs-extra">+{runs.length - waiting}</span>
                ) : null}
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            ) : null}
          </>
        ) : firstLoad ? (
          <div className="m-list__state m-home__hero-state" aria-busy="true">
            <span className="m-list__state-icon" aria-hidden="true">
              <span className="m-spinner" />
            </span>
            <p className="m-list__state-title">正在连接工作电脑…</p>
            <p>{online ? '正在读取项目列表。' : '正在等待这台电脑回答。'}</p>
          </div>
        ) : workspacesError ? (
          <div className="m-list__state m-home__hero-state" role="alert">
            <span className="m-list__state-icon" aria-hidden="true">
              <AlertCircle size={20} />
            </span>
            <p className="m-list__state-title">无法加载项目</p>
            <p>{workspacesError}</p>
            <button type="button" className="m-list__retry" onClick={() => void refreshHome()}>
              重试
            </button>
          </div>
        ) : (
          <div className="m-list__state m-home__hero-state">
            <span className="m-list__state-icon" aria-hidden="true">
              <Folder size={20} />
            </span>
            <p className="m-list__state-title">还没有项目</p>
            <p>在电脑上的 Pi Desktop 里添加一个项目，就能从这里开始对话。</p>
          </div>
        )}
      </main>

      <div className="m-home__dock">
        <div className="m-home__compose" data-home-compose>
          {target ? (
            <>
              <Composer
                value={draft}
                onChange={(value) => setDraft(draftKey, value)}
                onSend={() => void submit()}
                busy={busy}
                images={images}
                onAddImages={(files) => void addImages(files)}
                onRemoveImage={removeImage}
                picking={picking}
                attachError={attachError}
                placeholder={`在「${target.name}」里发消息…`}
                inputId="remote-home-compose"
                aboveDock={
                  <div className="m-dock-pills">
                    <RemoteMachinePill />
                    <button
                      type="button"
                      className="m-target-pill"
                      data-compose-target
                      aria-label={`新对话在「${target.name}」中开始，点击更换项目`}
                      onClick={() => openSheet('new-chat')}
                    >
                      <span
                        className="m-target-pill__icon"
                        data-icon-color={target.iconColor}
                        aria-hidden="true"
                      >
                        {target.icon || <Folder size={12} />}
                      </span>
                      <span className="m-target-pill__name">{target.name}</span>
                      <ChevronDown size={13} aria-hidden="true" />
                    </button>
                  </div>
                }
                modelLabel={modelLabel}
                thinkingLabel={thinkingLabel}
                thinkingDisabled={thinkingDisabled}
                onPickModel={() => openSheet('model')}
                onPickThinking={() => openSheet('thinking')}
              />
              {startError ? (
                <p className="m-conv__error m-home__error" role="alert">
                  {startError}
                </p>
              ) : null}
            </>
          ) : (
            <div className="m-dock-pills m-dock-pills--solo">
              <RemoteMachinePill />
            </div>
          )}
        </div>
      </div>

      {drawerOpen ? (
        <ConversationDrawer
          targetWorkspaceId={target?.id ?? ''}
          onClose={() => setDrawerOpen(false)}
          onOpenConversation={openConversation}
          onNewChatIn={newChatIn}
        />
      ) : null}
    </div>
  )
}
