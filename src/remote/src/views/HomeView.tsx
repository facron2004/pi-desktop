import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type { RefObject, TouchEvent as ReactTouchEvent } from 'react'
import { ChevronDown, ChevronRight, Folder, Menu, Settings2, Smartphone, X } from 'lucide-react'
import { Composer } from '../components/Composer'
import { ConversationDrawer } from '../components/ConversationDrawer'
import {
  clearAttachments,
  draftImageLimit,
  loadAttachments,
  prepareAttachments,
  saveAttachments,
  type DraftImage
} from '../lib/attachments'
import { CONNECTION_LABEL, connectionTone, machineLine } from '../lib/connection-info'
import { composeTarget } from '../lib/drawer'
import { isStandalone } from '../lib/mobile'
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
  const serverInfo = useAppStore((state) => state.serverInfo)
  const connection = useAppStore((state) => state.connection)
  const workspaces = useAppStore((state) => state.workspaces)
  const workspacesLoading = useAppStore((state) => state.workspacesLoading)
  const workspacesError = useAppStore((state) => state.workspacesError)
  const activity = useAppStore((state) => state.activity)
  const composeWorkspaceId = useAppStore((state) => state.composeWorkspaceId)
  const setComposeWorkspace = useAppStore((state) => state.setComposeWorkspace)
  const installHintDismissed = useAppStore((state) => state.installHintDismissed)
  const refreshHome = useAppStore((state) => state.refreshHome)
  const openConversation = useAppStore((state) => state.openConversation)
  const openSheet = useAppStore((state) => state.openSheet)
  const dismissInstallHint = useAppStore((state) => state.dismissInstallHint)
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

  useEffect(() => {
    // `boot()` already loads the account; this covers arriving from the pairing
    // screen or a cold cache with nothing on disk.
    const state = useAppStore.getState()
    if (state.workspaces.length === 0 && !state.workspacesLoading) void refreshHome()
  }, [refreshHome])

  useEffect(() => {
    setImages(draftKey ? loadAttachments(draftKey) : [])
    setAttachError('')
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
  const tone = connectionTone(connection)
  const host = typeof window !== 'undefined' ? window.location.host : ''
  const meta = machineLine({ version: serverInfo?.version ?? '', network: serverInfo?.network, host })

  const text = draft.trim()
  const canSend = Boolean(target) && text.length > 0 && !busy

  const addImages = async (files: File[]): Promise<void> => {
    if (!draftKey) return
    setPicking(true)
    setAttachError('')
    try {
      const result = await prepareAttachments(files, draftImageLimit() - images.length)
      if (result.images.length > 0) {
        const next = [...images, ...result.images].slice(0, draftImageLimit())
        saveAttachments(draftKey, next)
        setImages(next)
      }
      if (result.rejected > 0) {
        setAttachError(
          result.rejected === 1
            ? '有一张图片无法添加：格式不支持，或压缩后仍然太大。'
            : `${result.rejected} 张图片无法添加：格式不支持，或压缩后仍然太大。`
        )
      }
    } finally {
      setPicking(false)
    }
  }

  const removeImage = (id: string): void => {
    if (!draftKey) return
    const next = images.filter((image) => image.id !== id)
    saveAttachments(draftKey, next)
    setImages(next)
  }

  const submit = async (): Promise<void> => {
    if (!target || !canSend) return
    setBusy(true)
    try {
      const sentIds = images.map((image) => image.id).join(',')
      const outgoing = images.map(({ data, mimeType }) => ({ data, mimeType }))
      // The store clears the draft and navigates to the new conversation, so
      // this view is usually unmounted before the request settles. A failed
      // send leaves the draft and its pictures where they were.
      const result = await startConversation(target.id, draft, outgoing)
      if (result !== null && loadAttachments(draftKey).map((image) => image.id).join(',') === sentIds) {
        clearAttachments(draftKey)
        setImages([])
      }
    } finally {
      setBusy(false)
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
      ? `打开对话列表，${waiting} 个对话在等你回答`
      : runs.length > 0
        ? `打开对话列表，${runs.length} 个对话正在运行`
        : '打开对话列表'
  const showInstall = !installHintDismissed && !isStandalone()

  return (
    <>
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
          <Menu size={21} aria-hidden="true" />
          {runs.length > 0 ? (
            <span className="m-home__badge" aria-hidden="true">
              {runs.length}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          className="m-home__corner"
          data-device-button
          aria-label="设备与连接"
          onClick={() => openSheet('device')}
        >
          <Settings2 size={19} aria-hidden="true" />
        </button>
      </header>

      <div className="m-home__stage">
        <button
          type="button"
          className="m-home__machine"
          data-machine-info
          aria-label={`设备与连接：Pi Desktop，${CONNECTION_LABEL[connection]}${meta ? `，${meta}` : ''}`}
          onClick={() => openSheet('device')}
        >
          <span className="m-home__machine-mark" aria-hidden="true">Pi</span>
          <span className="m-home__machine-text">
            <span className="m-home__machine-title">
              <span>Pi Desktop</span>
              <span className={`m-dot m-dot--${tone}`} aria-hidden="true" />
              <span className="m-home__machine-state">{CONNECTION_LABEL[connection]}</span>
            </span>
            {meta ? <span className="m-home__machine-meta">{meta}</span> : null}
          </span>
        </button>

        {runs.length > 0 ? (
          <button
            type="button"
            className="m-home__runs"
            data-home-runs
            onClick={() => setDrawerOpen(true)}
          >
            <span className={waiting > 0 ? 'm-dot m-dot--wait' : 'm-dot m-dot--live'} aria-hidden="true" />
            <span className="m-home__runs-text">
              {waiting > 0 ? `${waiting} 个对话在等你回答` : `${runs.length} 个对话正在运行`}
            </span>
            {waiting > 0 && runs.length > waiting ? (
              <span className="m-home__runs-extra">另有 {runs.length - waiting} 个运行中</span>
            ) : null}
            <ChevronRight size={15} aria-hidden="true" />
          </button>
        ) : null}

        <div className="m-home__compose" data-home-compose>
          {target ? (
            <>
              <div className="m-home__target-row">
                <button
                  type="button"
                  className="m-home__target"
                  data-compose-target
                  aria-label={`新对话在「${target.name}」中开始，点击更换项目`}
                  onClick={() => openSheet('new-chat')}
                >
                  <span className="m-home__target-icon" aria-hidden="true">
                    {target.icon || <Folder size={14} />}
                  </span>
                  <span className="m-home__target-name">{target.name}</span>
                  <ChevronDown size={14} aria-hidden="true" />
                </button>
              </div>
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
                placeholder={`在「${target.name}」里做点什么…`}
                inputId="remote-home-compose"
              />
              {startError ? (
                <p className="m-conv__error" role="alert">
                  {startError}
                </p>
              ) : null}
              {showInstall ? (
                <div className="m-home__install" data-install-card>
                  <Smartphone size={17} aria-hidden="true" className="m-home__install-icon" />
                  <p className="m-home__install-text">把 Pi 装到主屏幕，打开即用</p>
                  <button
                    type="button"
                    className="m-home__install-action"
                    data-install-action
                    onClick={() => openSheet('install')}
                  >
                    安装
                  </button>
                  <button
                    type="button"
                    className="m-home__install-close"
                    aria-label="关闭安装提示"
                    onClick={dismissInstallHint}
                  >
                    <X size={15} aria-hidden="true" />
                  </button>
                </div>
              ) : null}
            </>
          ) : firstLoad ? (
            <div className="m-list__state" aria-busy="true">
              <p className="m-list__state-title">正在连接工作电脑…</p>
              <p>{online ? '正在读取项目列表。' : '正在等待这台电脑回答。'}</p>
            </div>
          ) : workspacesError ? (
            <div className="m-list__state" role="alert">
              <p className="m-list__state-title">无法加载项目</p>
              <p>{workspacesError}</p>
              <button type="button" className="m-list__retry" onClick={() => void refreshHome()}>
                重试
              </button>
            </div>
          ) : (
            <div className="m-list__state">
              <p className="m-list__state-title">还没有项目</p>
              <p>在电脑上的 Pi Desktop 里添加一个项目，就能从这里开始对话。</p>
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
    </>
  )
}
