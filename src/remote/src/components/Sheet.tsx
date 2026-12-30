import { useEffect, useRef, type ReactNode, type TouchEvent as ReactTouchEvent } from 'react'
import { X } from 'lucide-react'

interface SheetProps {
  kind: 'device' | 'install' | 'session-actions' | 'new-chat' | 'model' | 'thinking'
  title: string
  description?: string
  /** A write is in flight: Escape and the backdrop cannot dismiss the sheet. */
  locked?: boolean
  onClose: () => void
  children: ReactNode
}

const DISMISS_DISTANCE_PX = 88
const DISMISS_VELOCITY_PX_MS = 0.45
const DRAG_SLOP_PX = 8

/**
 * A bottom sheet, built on <dialog> so the platform owns modality, focus and
 * Escape. A phone is used one-handed; a sheet that rises from the bottom edge
 * keeps its controls under the thumb, and a centred modal does not.
 */
export function Sheet({ kind, title, description, locked, onClose, children }: SheetProps) {
  const ref = useRef<HTMLDialogElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const unmountingRef = useRef(false)
  const snapTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const dragRef = useRef<{
    startX: number
    startY: number
    startedAt: number
    claimed: boolean
    dy: number
    fromBody: boolean
  } | null>(null)

  useEffect(() => {
    unmountingRef.current = false
    const dialog = ref.current
    if (!dialog) return
    if (!dialog.open) dialog.showModal()
    // Focus the card container on open unless a child already claimed focus
    // (e.g. an autoFocus input): otherwise `<dialog>.showModal()` puts a loud
    // focus ring on the top-right close icon every time a sheet opens by touch.
    const card = cardRef.current
    if (card && (!card.contains(document.activeElement) || document.activeElement === closeRef.current)) {
      card.focus({ preventScroll: true })
    }
    return () => {
      unmountingRef.current = true
      if (snapTimerRef.current) clearTimeout(snapTimerRef.current)
      if (dialog.open) dialog.close()
    }
  }, [])

  const snapBack = (): void => {
    const card = cardRef.current
    if (!card) return
    card.removeAttribute('data-dragging')
    card.setAttribute('data-snapping', 'true')
    card.style.transform = ''
    if (snapTimerRef.current) clearTimeout(snapTimerRef.current)
    snapTimerRef.current = setTimeout(() => {
      card.removeAttribute('data-snapping')
    }, 220)
  }

  useEffect(() => {
    if (!locked) return
    const active = dragRef.current
    dragRef.current = null
    if (active?.claimed) snapBack()
  }, [locked])

  const startDrag = (event: ReactTouchEvent, fromBody: boolean): void => {
    if (locked || event.touches.length !== 1) {
      const active = dragRef.current
      dragRef.current = null
      if (active?.claimed) snapBack()
      return
    }
    if (event.target instanceof Element && event.target.closest('input, textarea, select')) return
    if (fromBody && (bodyRef.current?.scrollTop ?? 0) > 0) return
    const touch = event.touches[0]
    if (!touch) return
    dragRef.current = {
      startX: touch.clientX,
      startY: touch.clientY,
      startedAt: Date.now(),
      claimed: false,
      dy: 0,
      fromBody
    }
  }

  const moveDrag = (event: ReactTouchEvent): void => {
    const state = dragRef.current
    if (!state || locked || event.touches.length !== 1) {
      dragRef.current = null
      if (state?.claimed) snapBack()
      return
    }
    const touch = event.touches[0]
    if (!touch) return
    const dx = touch.clientX - state.startX
    const dy = touch.clientY - state.startY
    if (!state.claimed) {
      if (dy < DRAG_SLOP_PX) {
        if (dy < -DRAG_SLOP_PX || Math.abs(dx) > DRAG_SLOP_PX) dragRef.current = null
        return
      }
      if (Math.abs(dx) > Math.abs(dy)) {
        dragRef.current = null
        return
      }
      if (state.fromBody && (bodyRef.current?.scrollTop ?? 0) > 0) {
        dragRef.current = null
        return
      }
      state.claimed = true
      cardRef.current?.setAttribute('data-dragging', 'true')
      cardRef.current?.removeAttribute('data-snapping')
    }
    state.dy = Math.max(0, dy)
    if (cardRef.current) {
      cardRef.current.style.transform = `translateY(${Math.round(state.dy)}px)`
    }
  }

  const endDrag = (): void => {
    const state = dragRef.current
    dragRef.current = null
    const card = cardRef.current
    if (!state || !state.claimed || !card) return
    card.removeAttribute('data-dragging')
    const elapsed = Math.max(1, Date.now() - state.startedAt)
    const velocity = state.dy / elapsed
    if (!locked && (state.dy >= DISMISS_DISTANCE_PX || (state.dy >= 36 && velocity >= DISMISS_VELOCITY_PX_MS))) {
      onClose()
      return
    }
    snapBack()
  }

  return (
    <dialog
      ref={ref}
      className="m-sheet"
      data-sheet={kind}
      data-dialog
      aria-label={title}
      onClose={() => {
        if (!unmountingRef.current && !locked) onClose()
      }}
      // Escape closes a native <dialog> itself; while a save is running that
      // would unmount nothing (the store still says the sheet is open) and
      // leave the menu unopenable until navigation.
      onCancel={(event) => {
        if (locked) event.preventDefault()
      }}
      onClick={(event) => {
        // The backdrop is the dialog element itself; a tap outside the card
        // dismisses, a tap inside must not.
        if (event.target === ref.current && !locked) onClose()
      }}
    >
      <div className="m-sheet__card" ref={cardRef} tabIndex={-1}>
        <header
          className="m-sheet__head"
          data-has-desc={description ? 'true' : undefined}
          onTouchStart={(event) => startDrag(event, false)}
          onTouchMove={moveDrag}
          onTouchEnd={endDrag}
          onTouchCancel={endDrag}
        >
          <div>
            <h2>{title}</h2>
            {description ? <p>{description}</p> : null}
          </div>
          <button
            ref={closeRef}
            type="button"
            className="m-bar__icon"
            disabled={locked}
            onClick={() => {
              if (!locked) onClose()
            }}
            aria-label="关闭"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>
        <div
          className="m-sheet__body"
          ref={bodyRef}
          onTouchStart={(event) => startDrag(event, true)}
          onTouchMove={moveDrag}
          onTouchEnd={endDrag}
          onTouchCancel={endDrag}
        >
          {children}
        </div>
      </div>
    </dialog>
  )
}
