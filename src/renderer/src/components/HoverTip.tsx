import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { contextHit } from '../lib/context-hit'
import {
  HOVER_TIP_ID,
  NATIVE_TITLE_STASH,
  clipTipText,
  expandedPopupHidesTip,
  placeHoverTip,
  readTipText,
  windowShellBottom,
  restoreNativeTitle,
  suppressNativeTitle,
  tipIsRedundant,
  tipShape
} from '../lib/hover-tip'
import '../styles/hover-tip.css'

/**
 * One bubble for every native `title` tooltip in the window.
 *
 * The OS tooltip cannot be themed and it appears on its own timer, so the
 * title is lifted off the element while the pointer rests there and drawn
 * here instead. A title that only repeats text the control already shows in
 * full is not drawn — the words are already on the screen — but it is still
 * disarmed, or the OS bubble would answer in its place.
 *
 * The delay is long enough that crossing a toolbar does not flash a bubble,
 * and short once one is already up, so a row of icon buttons reads as one
 * family. The first one waits; the next one follows.
 */

const OPEN_DELAY = 480
const WARM_DELAY = 80
const WARM_WINDOW = 500
const POINTER_FOCUS_WINDOW_MS = 600
const DESCRIBED = 'data-pi-tip-described'

interface ShownTip {
  text: string
  usage: boolean
  mono: boolean
  wrap: boolean
  left: number
  top: number
  placed: boolean
  key: number
}

interface TipSession {
  host: HTMLElement | null
  contextId?: string
  /** The host whose tip a click dismissed. It stays down until the pointer leaves. */
  dismissed: HTMLElement | null
  /** What that host said when the click dismissed it; a later change re-arms. */
  dismissedText: string
  openTimer: number | null
  observer: MutationObserver | null
  disconnectObserver: MutationObserver | null
  disconnectFrame: number
  cursor: { x: number; y: number } | null
  lastShownAt: number
  /** A click focuses its target too. That focus must not open a second bubble. */
  lastPointerDown: number
  key: number
  fromPointer: boolean
  visible: boolean
  alive: boolean
}

function eventElement(node: EventTarget | null): Element | null {
  if (node instanceof Element) return node
  // A pointer event can report the text node inside a labelled control.
  if (node instanceof Text) return node.parentElement
  return null
}

/**
 * An icon-only button names itself with `aria-label`. With no `title` it had
 * no bubble at all — and that is exactly the control a bubble exists for: a
 * glyph cannot say what it does. A button with visible words is already
 * saying them and is left alone.
 */
function iconOnlyControl(target: Element): HTMLElement | null {
  const button = target.closest<HTMLElement>('button[aria-label]')
  if (!button) return null
  if (!button.textContent?.trim()) return button
  return button.innerText.trim() ? null : button
}

function findTipHost(node: EventTarget | null): HTMLElement | null {
  const target = eventElement(node)
  if (!target) return null
  const el =
    target.closest<HTMLElement>(`[title], [${NATIVE_TITLE_STASH}]`) ?? iconOnlyControl(target)
  if (!(el instanceof HTMLElement)) return null
  // A control can opt out of the bubble while keeping its aria-label. It is
  // reserved for controls that draw their own explanation, or where a bubble
  // would cover content the reader is actively working with.
  if (el.closest('[data-pi-tip-ignore]')) return null
  if (el.closest('.hover-tip, .sidebar-tip')) return null
  if (el instanceof HTMLOptionElement || el instanceof HTMLOptGroupElement) return null
  if (el.isContentEditable) return null
  if (!readTipText(el)) return null
  return el
}

/**
 * Could this mutation batch have taken the host off the screen?
 *
 * A host stops being visible in exactly two ways: its own subtree is removed
 * from the document, or one of its ancestors gains a class, style or `hidden`
 * attribute that hides it. Anything else — a streamed answer appending text
 * nodes a thousand pixels away, a sibling re-rendering — cannot, and must not
 * arm a check whose only content is a forced layout.
 *
 * An attribute on an ancestor is the cheap half: the target is known, and
 * `contains` answers it without touching style. A removed node is the other
 * half: the record keeps the parent it was removed from, so a host that is
 * still connected cannot have been the node that went.
 */
function batchCanHideHost(host: HTMLElement, mutations: MutationRecord[]): boolean {
  for (const mutation of mutations) {
    if (mutation.type === 'attributes') {
      const target = mutation.target
      if (target instanceof Node && (target === host || target.contains(host))) return true
      continue
    }
    if (mutation.type !== 'childList') continue
    for (const node of mutation.removedNodes) {
      if (node === host || (node instanceof Node && node.contains(host))) return true
    }
  }
  return false
}

function overflows(el: HTMLElement): boolean {
  return el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1
}

function labelState(host: HTMLElement): { text: string; truncated: boolean } {
  if (!host.textContent?.trim()) return { text: '', truncated: false }
  if (host.childElementCount > 40) return { text: '', truncated: true }
  let truncated = overflows(host)
  if (!truncated) {
    const nodes = host.querySelectorAll<HTMLElement>('*')
    const limit = Math.min(nodes.length, 24)
    for (let index = 0; index < limit; index += 1) {
      const node = nodes[index]
      if (node && overflows(node)) {
        truncated = true
        break
      }
    }
  }
  return { text: host.innerText.replace(/\s+/g, ' ').trim(), truncated }
}

/** A rich card is already describing this control. A second bubble would cover it. */
function describedElsewhere(host: HTMLElement): boolean {
  const ids = host.getAttribute('aria-describedby')
  if (!ids) return false
  for (const id of ids.split(/\s+/)) {
    if (!id || id === HOVER_TIP_ID) continue
    const node = document.getElementById(id)
    if (node?.getAttribute('role') === 'tooltip' && node.getClientRects().length > 0) return true
  }
  return false
}

/**
 * The file-change row opens its own preview above itself. The row's title is
 * the path, and a second bubble would land on that preview.
 */
function ownedByCustomFloat(host: HTMLElement): boolean {
  return Boolean(host.closest('.file-change') && document.querySelector('.file-change__preview'))
}

/**
 * The control's own popup is open and names it. A popup that opens elsewhere —
 * the tools panel, the sidebar — does not count, or an icon-only toggle would
 * lose its only label exactly while it reads "Hide …". `Popover` marks its
 * trigger's wrapper while open, which also covers triggers that open a dialog
 * without `aria-haspopup`.
 */
function ownPopupIsOpen(host: HTMLElement): boolean {
  if (
    expandedPopupHidesTip(
      host.getAttribute('aria-expanded'),
      host.getAttribute('aria-haspopup')
    )
  ) {
    return true
  }
  return Boolean(host.closest('.popover-wrap[data-open="true"]'))
}

function skipVisual(host: HTMLElement, text: string): boolean {
  if (ownPopupIsOpen(host)) return true
  if (ownedByCustomFloat(host)) return true
  if (describedElsewhere(host)) return true
  const label = labelState(host)
  return tipIsRedundant(text, label.text, label.truncated)
}

function linkDescribed(host: HTMLElement): void {
  if (host.getAttribute(DESCRIBED)) return
  const existing = host.getAttribute('aria-describedby')
  if (!existing) {
    host.setAttribute('aria-describedby', HOVER_TIP_ID)
    host.setAttribute(DESCRIBED, 'set')
    return
  }
  if (!existing.split(/\s+/).includes(HOVER_TIP_ID)) {
    host.setAttribute('aria-describedby', `${existing} ${HOVER_TIP_ID}`)
    host.setAttribute(DESCRIBED, 'append')
  }
}

function unlinkDescribed(host: HTMLElement): void {
  const mode = host.getAttribute(DESCRIBED)
  if (!mode) return
  host.removeAttribute(DESCRIBED)
  const ids = (host.getAttribute('aria-describedby') ?? '')
    .split(/\s+/)
    .filter((id) => id && id !== HOVER_TIP_ID)
  if (mode === 'append' && ids.length > 0) host.setAttribute('aria-describedby', ids.join(' '))
  else host.removeAttribute('aria-describedby')
}

export function HoverTip() {
  const [tip, setTip] = useState<ShownTip | null>(null)
  const tipRef = useRef<HTMLDivElement>(null)
  const dismissHostRef = useRef<((host: HTMLElement) => void) | null>(null)
  const session = useRef<TipSession>({
    host: null,
    dismissed: null,
    dismissedText: '',
    openTimer: null,
    observer: null,
    disconnectObserver: null,
    disconnectFrame: 0,
    cursor: null,
    lastShownAt: 0,
    lastPointerDown: 0,
    key: 0,
    fromPointer: false,
    visible: false,
    alive: true
  })

  useLayoutEffect(() => {
    const node = tipRef.current
    const host = session.current.host
    if (!tip || !node || !host) return
    if (!host.isConnected) {
      dismissHostRef.current?.(host)
      return
    }
    const place = () => {
      const currentHost = session.current.host
      const panel = tipRef.current
      if (!currentHost || !panel) return
      if (!currentHost.isConnected || currentHost.getClientRects().length === 0) {
        dismissHostRef.current?.(currentHost)
        return
      }
      const rect = currentHost.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) {
        dismissHostRef.current?.(currentHost)
        return
      }
      if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) {
        return
      }
      const next = placeHoverTip(
        { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        { width: panel.offsetWidth, height: panel.offsetHeight },
        session.current.cursor,
        { width: window.innerWidth, height: window.innerHeight },
        8,
        8,
        windowShellBottom()
      )
      setTip((current) => {
        if (!current) return current
        if (current.placed && current.left === next.left && current.top === next.top) return current
        return { ...current, left: next.left, top: next.top, placed: true }
      })
    }
    place()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [tip?.key, tip?.text])

  useEffect(() => {
    const state = session.current
    state.alive = true

    const clearTimer = () => {
      // A deferred context read may outlive its timer, even when the pointer
      // leaves and comes back to the same DOM node before it resolves.
      state.key++
      if (state.openTimer !== null) {
        window.clearTimeout(state.openTimer)
        state.openTimer = null
      }
    }

    const unwatch = () => {
      state.observer?.disconnect()
      state.observer = null
      state.disconnectObserver?.disconnect()
      state.disconnectObserver = null
      if (state.disconnectFrame !== 0) {
        window.cancelAnimationFrame(state.disconnectFrame)
        state.disconnectFrame = 0
      }
    }

    const hideVisual = () => {
      if (state.visible) state.lastShownAt = Date.now()
      state.visible = false
      if (state.host) unlinkDescribed(state.host)
      setTip(null)
    }

    const release = (host: HTMLElement) => {
      unwatch()
      unlinkDescribed(host)
      restoreNativeTitle(host)
      if (state.host === host) {
        state.host = null
        state.contextId = undefined
        state.fromPointer = false
      }
    }

    const dismissHost = (host: HTMLElement) => {
      clearTimer()
      state.dismissed = null
      state.dismissedText = ''
      hideVisual()
      release(host)
    }
    dismissHostRef.current = dismissHost

    const watch = (host: HTMLElement) => {
      unwatch()
      const observer = new MutationObserver(() => {
        if (!state.alive) return
        if (!host.isConnected || host.getClientRects().length === 0) {
          dismissHost(host)
          return
        }
        if (state.fromPointer || state.visible) suppressNativeTitle(host)
        const text = clipTipText(readTipText(host))
        // A click dismisses the bubble, but a control that flips its own name
        // (the tools-panel and task-rail toggles do) has just changed meaning
        // under the pointer. Staying down until the pointer leaves hid exactly
        // the name the reader needs; let the new one arrive after the usual
        // delay, without moving the mouse.
        if (
          !state.visible &&
          state.dismissed === host &&
          state.dismissedText &&
          text !== state.dismissedText
        ) {
          state.dismissed = null
          state.dismissedText = ''
          clearTimer()
          if (text) {
            state.openTimer = window.setTimeout(show, OPEN_DELAY)
          }
          return
        }
        if (!state.visible) return
        if (ownPopupIsOpen(host) || ownedByCustomFloat(host)) {
          hideVisual()
          return
        }
        if (!text) {
          hideVisual()
          return
        }
        const shape = tipShape(text)
        setTip((current) => {
          if (!current || (current.text === text && current.mono === shape.mono && current.wrap === shape.wrap)) {
            return current
          }
          return { ...current, text, mono: shape.mono, wrap: shape.wrap, placed: false }
        })
      })
      observer.observe(host, { attributes: true, attributeFilter: ['title', 'aria-label', 'aria-expanded'] })
      state.observer = observer

      // Chromium drops `pointerout` when a hovered node unmounts or its
      // ancestor flips to `display: none`. Coalesce body tree checks to one
      // rAF per frame while a host is active so ghosts cannot linger on screen.
      // The class/style attributes are watched especially for that flip: the
      // pointer-move path no longer forces a layout to notice it, so the frame
      // path is what dismisses a host hidden by a class change.
      //
      // Only a batch that *could* have removed the host arms that frame check.
      // A streamed answer mutates the transcript on every frame, and each
      // `getClientRects()` is a synchronous style and layout pass over a
      // layout-dirty document — so watching every mutation in the window made
      // one forced layout per frame of every run, for a host nothing touched.
      // A host can only disappear through its own ancestor chain: a node that
      // is removed, or an ancestor that gains a hiding class, style or
      // `hidden`. A text node appended inside the transcript is neither.
      if (document.body) {
        const disconnectObserver = new MutationObserver((mutations) => {
          if (!state.alive || state.disconnectFrame !== 0) return
          if (!batchCanHideHost(host, mutations)) return
          state.disconnectFrame = window.requestAnimationFrame(() => {
            state.disconnectFrame = 0
            if (!state.alive || state.host !== host) return
            if (!host.isConnected || host.getClientRects().length === 0) {
              dismissHost(host)
            }
          })
        })
        disconnectObserver.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['class', 'style', 'hidden']
        })
        state.disconnectObserver = disconnectObserver
      }
    }

    const show = async () => {
      if (!state.alive) return
      state.openTimer = null
      const host = state.host
      if (!host || !host.isConnected || host.getClientRects().length === 0) {
        if (host) dismissHost(host)
        return
      }
      suppressNativeTitle(host)
      const contextId = state.contextId
      let text: string | undefined
      if (contextId) {
        const key = state.key
        const active = () => state.alive && state.key === key && state.host === host && host.isConnected
        try {
          const { contextTooltip } = await import('../lib/context-tooltip')
          if (!active()) return
          text = await contextTooltip(contextId)
        } catch {
          // A hover must not interrupt reading if the session is unavailable.
          return
        }
        if (!active() || window.getSelection()?.isCollapsed === false) return
      } else {
        text = clipTipText(readTipText(host))
      }
      // Never flatten a large Markdown or tool-output tree to check whether
      // its text repeats a usage reading.
      if (!text || (!contextId && skipVisual(host, text))) {
        hideVisual()
        return
      }
      linkDescribed(host)
      state.visible = true
      state.lastShownAt = Date.now()
      state.key += 1
      const shape = tipShape(text)
      setTip({
        text,
        usage: Boolean(contextId),
        mono: shape.mono,
        wrap: shape.wrap,
        left: 0,
        top: 0,
        placed: false,
        key: state.key
      })
    }

    const engage = (host: HTMLElement, fromPointer: boolean, contextId?: string) => {
      if (host === state.host || host === state.dismissed) return
      const warm = state.visible || Date.now() - state.lastShownAt < WARM_WINDOW
      clearTimer()
      if (state.host) {
        hideVisual()
        release(state.host)
      }
      state.host = host
      state.contextId = contextId
      state.dismissed = null
      state.dismissedText = ''
      state.fromPointer = fromPointer
      if (!fromPointer) state.cursor = null
      if (fromPointer) suppressNativeTitle(host)
      watch(host)
      state.openTimer = window.setTimeout(show, warm ? WARM_DELAY : OPEN_DELAY)
    }

    const onPointerOver = (event: PointerEvent) => {
      state.cursor = { x: event.clientX, y: event.clientY }
      const host = findTipHost(event.target)
      if (host) return engage(host, true)
      const target = eventElement(event.target)
      const hit = target?.closest('[data-context-inspection]') && event.pointerType !== 'touch' && !event.buttons
        ? contextHit(target) : undefined
      if (hit) {
        engage(hit.host, true, hit.id)
      } else if (state.contextId && state.host) {
        // Nested links and controls own their pointer even without a title.
        dismissHost(state.host)
      }
    }

    // A pointer move never forces style and layout. `getClientRects()` on this
    // path ran a synchronous reflow per event while the transcript was
    // streaming — measured in the app at 0.8 ms median and 3.1 ms at the tail —
    // and the frame's own layout ran again afterwards. `isConnected` is a flag
    // read; the box check belongs to the frame path below, which sees a host
    // hidden by a class change because the body observer watches the attributes
    // that hide things.
    const onPointerMove = (event: PointerEvent) => {
      const host = state.host
      if (!host) return
      if (!host.isConnected) {
        dismissHost(host)
        return
      }
      state.cursor = { x: event.clientX, y: event.clientY }
    }

    const onPointerOut = (event: PointerEvent) => {
      const host = state.host
      if (!host) return
      const next = event.relatedTarget
      if (next instanceof Node && host.contains(next)) return
      if (!(event.target instanceof Node) || !host.contains(event.target)) return
      clearTimer()
      state.dismissed = null
      state.dismissedText = ''
      hideVisual()
      release(host)
    }

    const onPointerDown = () => {
      state.lastPointerDown = Date.now()
      if (!state.host) return
      clearTimer()
      state.dismissed = state.host
      state.dismissedText = clipTipText(readTipText(state.host))
      hideVisual()
    }

    const onFocusIn = (event: FocusEvent) => {
      // A click focuses the control under the pointer, and so does a test that
      // calls `element.click()`. `:focus-visible` is only set for a keyboard
      // focus, which is the one that has no pointer hover to explain the control.
      if (Date.now() - state.lastPointerDown < POINTER_FOCUS_WINDOW_MS) return
      const host = findTipHost(event.target)
      if (!host || !host.matches(':focus-visible')) return
      engage(host, false)
    }

    const onFocusOut = (event: FocusEvent) => {
      const host = state.host
      if (!host || state.fromPointer) return
      const next = event.relatedTarget
      if (next instanceof Node && host.contains(next)) return
      clearTimer()
      state.dismissed = null
      state.dismissedText = ''
      hideVisual()
      release(host)
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      // Only a card that is actually on screen owns the key: a card still
      // waiting out the hover delay has not been read yet, so the Escape is the
      // reader's, and the composer stops the run on any Escape nobody marked.
      if (state.visible) event.preventDefault()
      clearTimer()
      state.dismissed = state.host
      state.dismissedText = ''
      hideVisual()
    }

    const onScroll = () => {
      if (!state.host && !state.visible) return
      clearTimer()
      state.dismissed = null
      state.dismissedText = ''
      hideVisual()
      if (state.host) release(state.host)
    }

    const onBlur = () => {
      clearTimer()
      state.dismissed = null
      state.dismissedText = ''
      hideVisual()
      if (state.host) release(state.host)
    }

    document.addEventListener('pointerover', onPointerOver, true)
    document.addEventListener('pointermove', onPointerMove, true)
    document.addEventListener('pointerout', onPointerOut, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('focusin', onFocusIn, true)
    document.addEventListener('focusout', onFocusOut, true)
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('blur', onBlur)

    return () => {
      state.alive = false
      dismissHostRef.current = null
      clearTimer()
      hideVisual()
      if (state.host) release(state.host)
      document.removeEventListener('pointerover', onPointerOver, true)
      document.removeEventListener('pointermove', onPointerMove, true)
      document.removeEventListener('pointerout', onPointerOut, true)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('focusin', onFocusIn, true)
      document.removeEventListener('focusout', onFocusOut, true)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  if (!tip) return null

  return createPortal(
    <div
      ref={tipRef}
      id={HOVER_TIP_ID}
      key={tip.key}
      role="tooltip"
      className="hover-tip"
      data-usage={tip.usage || undefined}
      data-placed={tip.placed ? 'true' : undefined}
      data-wrap={tip.wrap ? 'true' : undefined}
      data-mono={tip.mono ? 'true' : undefined}
      style={{
        left: tip.left,
        top: tip.top,
        visibility: tip.placed ? 'visible' : 'hidden'
      }}
    >
      {tip.text}
    </div>,
    document.body
  )
}
