import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode
} from 'react'
import { createPortal } from 'react-dom'
import {
  Archive,
  ArchiveRestore,
  ChevronRight,
  Copy,
  CopyPlus,
  GitFork,
  Mail,
  MessageSquare,
  Pencil,
  Pin,
  Square,
  Trash2
} from 'lucide-react'
import { useT } from '../lib/i18n'

/**
 * The conversation's actions, shared by every door that opens them.
 *
 * The sidebar row's ellipsis, a right-click on the row and the conversation
 * title's ellipsis all render this one menu, so the three cannot drift apart.
 * The title bar used to carry export and the session tree here; those are the
 * app's actions and stay with the app, while this menu is the conversation's.
 */
export interface ConversationMenuProps {
  close: () => void
  /** A JSONL on disk answers pin/rename/copy/branch/archive/delete. */
  onDisk: boolean
  running: boolean
  stopping: boolean
  archived: boolean
  pinned: boolean
  /** The rename row is hidden while a child conversation is on screen. */
  canRename?: boolean
  /** Already translated: the branch rows are disabled while the run goes. */
  branchDisabledReason?: string
  /** P/R/A act as accelerators while this menu owns the keyboard. */
  accelerators?: boolean
  onTogglePin: () => void
  onStartRename: () => void
  onCopy: (kind: 'conversation' | 'answer') => void
  onMarkUnread: () => void
  onFork: () => void
  onDuplicate: () => void
  onStop: () => void
  onToggleArchive: () => void
  onDelete: () => void
}

export function ConversationMenu({
  close,
  onDisk,
  running,
  stopping,
  archived,
  pinned,
  canRename = true,
  branchDisabledReason,
  accelerators = true,
  onTogglePin,
  onStartRename,
  onCopy,
  onMarkUnread,
  onFork,
  onDuplicate,
  onStop,
  onToggleArchive,
  onDelete
}: ConversationMenuProps) {
  const t = useT()
  const menuRef = useRef<HTMLDivElement>(null)

  // Both doors land the reader on the first action, as the row menu always
  // did; the arrows then walk the rows through the popover's own walker.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [])

  const branchDisabled = running || stopping

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={t('More actions')}
      onKeyDown={(event) => {
        // The letters shown on the rows' right edge are menu accelerators, not
        // app-wide chords: they act only while this menu owns the keyboard.
        if (!accelerators) return
        if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
        if (event.target instanceof Element && event.target.closest('.menu-sub__panel')) return
        if (!onDisk) return
        const act = (run: () => void): void => {
          event.preventDefault()
          close()
          run()
        }
        if (event.key === 'p' || event.key === 'P') act(onTogglePin)
        else if ((event.key === 'r' || event.key === 'R') && canRename) act(onStartRename)
        else if (event.key === 'a' || event.key === 'A') act(onToggleArchive)
      }}
    >
      {/* Pinning, renaming and deleting all address a JSONL file. A
          conversation Pi has not written yet has none, so its menu offers
          only what its own process can answer. */}
      {onDisk ? (
        <button
          type="button"
          className="popover__item"
          role="menuitem"
          aria-keyshortcuts="P"
          onClick={() => {
            close()
            onTogglePin()
          }}
        >
          <Pin size={12} />
          <span className="popover__label">{pinned ? t('Unpin from top') : t('Pin to top')}</span>
          <span className="popover__hint" aria-hidden="true">P</span>
        </button>
      ) : null}
      {onDisk && canRename ? (
        <button
          type="button"
          className="popover__item"
          role="menuitem"
          aria-keyshortcuts="R"
          onClick={() => {
            close()
            onStartRename()
          }}
        >
          <Pencil size={12} />
          <span className="popover__label">{t('Rename')}</span>
          <span className="popover__hint" aria-hidden="true">R</span>
        </button>
      ) : null}
      {onDisk ? (
        <MenuSub label={t('Copy')} icon={<Copy size={12} />}>
          <button
            type="button"
            className="popover__item"
            role="menuitem"
            onClick={() => {
              close()
              onCopy('conversation')
            }}
          >
            <Copy size={12} />
            <span className="popover__label">{t('Copy conversation')}</span>
          </button>
          <button
            type="button"
            className="popover__item"
            role="menuitem"
            onClick={() => {
              close()
              onCopy('answer')
            }}
          >
            <MessageSquare size={12} />
            <span className="popover__label">{t('Copy the last answer')}</span>
          </button>
        </MenuSub>
      ) : null}
      {onDisk ? (
        <button
          type="button"
          className="popover__item"
          role="menuitem"
          onClick={() => {
            close()
            onMarkUnread()
          }}
        >
          <Mail size={12} />
          <span className="popover__label">{t('Mark as unread')}</span>
        </button>
      ) : null}
      {onDisk ? (
        <MenuSub label={t('Branch')} icon={<GitFork size={12} />}>
          <button
            type="button"
            className="popover__item"
            role="menuitem"
            disabled={branchDisabled}
            title={branchDisabledReason}
            onClick={() => {
              close()
              onFork()
            }}
          >
            <GitFork size={12} />
            <span className="popover__label">{t('Fork from the latest state')}</span>
          </button>
          <button
            type="button"
            className="popover__item"
            role="menuitem"
            disabled={branchDisabled}
            title={branchDisabledReason}
            onClick={() => {
              close()
              onDuplicate()
            }}
          >
            <CopyPlus size={12} />
            <span className="popover__label">{t('Duplicate this conversation')}</span>
          </button>
          {branchDisabled && branchDisabledReason ? (
            <p className="menu-sub__note" role="note">{branchDisabledReason}</p>
          ) : null}
        </MenuSub>
      ) : null}
      {running ? (
        <button
          type="button"
          className="popover__item"
          role="menuitem"
          disabled={stopping}
          onClick={() => {
            if (stopping) return
            close()
            onStop()
          }}
        >
          <Square size={12} />
          <span className="popover__label">
            {stopping ? t('Stopping…') : t('Stop this conversation')}
          </span>
        </button>
      ) : null}
      {onDisk ? (
        <button
          type="button"
          className="popover__item"
          role="menuitem"
          aria-keyshortcuts="A"
          onClick={() => {
            close()
            onToggleArchive()
          }}
        >
          {archived ? <ArchiveRestore size={12} /> : <Archive size={12} />}
          <span className="popover__label">{t(archived ? 'Restore' : 'Archive')}</span>
          {/* The archived row toggles the other way; its word alone is the
              reading, and `A` still toggles it. */}
          {archived ? null : <span className="popover__hint" aria-hidden="true">A</span>}
        </button>
      ) : null}
      {onDisk ? (
        <button
          type="button"
          className="popover__item popover__item--danger"
          role="menuitem"
          onClick={() => {
            close()
            onDelete()
          }}
        >
          <Trash2 size={12} />
          <span className="popover__label">{t('Delete')}</span>
        </button>
      ) : null}
    </div>
  )
}

interface Point {
  x: number
  y: number
}

type BridgeStyle = CSSProperties & {
  left: number
  top: number
  width: number
  height: number
}

/**
 * One row that opens its actions as a flyout card beside the menu.
 *
 * The flyout is a portal of its own: the conversation menu scrolls
 * (`overflow-y: auto`), so a child in its flow would be cut off, and the
 * indented list the menu used to draw made the reader read one menu inside
 * another. A pointer travelling from the row to the card crosses empty space,
 * so a transparent triangle — apex where the pointer left the row, base on the
 * card's near edge — keeps the card open across the gap. The triangle is
 * clipped, so it cannot swallow a press meant for the rows beside it.
 *
 * Keyboard is the submenu's own: ArrowRight opens it and focuses the first
 * action, ArrowLeft/Escape close it and hand focus back to its row, and the
 * arrows walk the actions. The parent menu's walker skips a focused row inside
 * `.menu-sub__panel` for the same reason.
 */
function MenuSub({ label, icon, children }: { label: string; icon: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const [parentId, setParentId] = useState<string | undefined>(undefined)
  const [bridge, setBridge] = useState<BridgeStyle | null>(null)
  const panelId = useId()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const pointer = useRef<Point | null>(null)
  const closeTimer = useRef<number | null>(null)

  const cancelClose = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }, [])

  const closeSoon = useCallback(() => {
    cancelClose()
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null
      setOpen(false)
      setBridge(null)
    }, 160)
  }, [cancelClose])

  useEffect(() => cancelClose, [cancelClose])

  const openNow = useCallback(() => {
    cancelClose()
    const panel = triggerRef.current?.closest('.popover')
    setParentId(panel?.getAttribute('data-popover-id') ?? undefined)
    setOpen(true)
  }, [cancelClose])

  const focusFirst = useCallback(() => {
    requestAnimationFrame(() => {
      panelRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    })
  }, [])

  // Beside the row, or on its other side when the window edge would clip it.
  useLayoutEffect(() => {
    if (!open) return
    const place = (): void => {
      const trigger = triggerRef.current
      const panel = panelRef.current
      if (!trigger || !panel) return
      const rect = trigger.getBoundingClientRect()
      // The row sits inside the menu card's own padding, so the card's edge —
      // not the row's — is what the flyout keeps its distance from: measuring
      // the row put the two cards flush against each other.
      const card = trigger.closest('.popover')?.getBoundingClientRect() ?? rect
      const width = panel.offsetWidth
      const height = panel.offsetHeight
      const edge = 8
      const gap = 6
      let left = card.right + gap
      if (left + width > innerWidth - edge) left = card.left - width - gap
      left = Math.max(edge, Math.min(left, innerWidth - edge - width))
      const top = Math.max(edge, Math.min(rect.top - 6, innerHeight - edge - height))
      panel.style.left = `${left}px`
      panel.style.top = `${top}px`
      panel.style.visibility = 'visible'
    }
    place()
    const observer = new ResizeObserver(place)
    if (panelRef.current) observer.observe(panelRef.current)
    window.addEventListener('resize', place)
    const onScroll = (event: Event): void => {
      if (!panelRef.current?.contains(event.target as Node)) place()
    }
    window.addEventListener('scroll', onScroll, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [open])

  const buildBridge = useCallback(() => {
    const trigger = triggerRef.current
    const panel = panelRef.current
    if (!trigger || !panel) {
      setBridge(null)
      return
    }
    const triggerRect = trigger.getBoundingClientRect()
    const panelRect = panel.getBoundingClientRect()
    const openedLeft = panelRect.right <= triggerRect.left
    const from = pointer.current ?? {
      x: openedLeft ? triggerRect.left : triggerRect.right,
      y: triggerRect.top + triggerRect.height / 2
    }
    const edgeX = openedLeft ? panelRect.right : panelRect.left
    if (openedLeft ? from.x <= edgeX : from.x >= edgeX) {
      setBridge(null)
      return
    }
    const points: Point[] = [
      from,
      { x: edgeX, y: panelRect.top },
      { x: edgeX, y: panelRect.bottom }
    ]
    const minX = Math.min(...points.map((point) => point.x))
    const minY = Math.min(...points.map((point) => point.y))
    const maxX = Math.max(...points.map((point) => point.x))
    const maxY = Math.max(...points.map((point) => point.y))
    setBridge({
      left: minX,
      top: minY,
      width: Math.max(1, maxX - minX),
      height: Math.max(1, maxY - minY),
      clipPath: `polygon(${points
        .map((point) => `${point.x - minX}px ${point.y - minY}px`)
        .join(', ')})`
    })
  }, [])

  const closeSubmenu = (returnFocus: boolean): void => {
    setOpen(false)
    setBridge(null)
    if (returnFocus) triggerRef.current?.focus()
  }

  return (
    <div
      className="menu-sub"
      role="none"
      data-open={open || undefined}
      onMouseEnter={() => {
        cancelClose()
        openNow()
      }}
      onMouseLeave={() => {
        if (open) window.requestAnimationFrame(buildBridge)
        closeSoon()
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className="popover__item popover__item--sub"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onMouseMove={(event) => {
          pointer.current = { x: event.clientX, y: event.clientY }
        }}
        // Keyboard activation (Enter/Space) reports detail === 0: toggle open
        // and focus the first enabled child. The pointer has already opened it
        // on the way in, so a pointer click must not close what the reader aims at.
        onClick={(event) => {
          if (event.detail === 0) {
            if (open) closeSubmenu(true)
            else {
              openNow()
              focusFirst()
            }
            return
          }
          openNow()
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowRight') {
            event.preventDefault()
            event.stopPropagation()
            openNow()
            focusFirst()
          }
          if ((event.key === 'ArrowLeft' || event.key === 'Escape') && open) {
            event.preventDefault()
            event.stopPropagation()
            closeSubmenu(true)
          }
        }}
      >
        {icon}
        <span className="popover__label">{label}</span>
        <ChevronRight size={12} className="popover__chevron" aria-hidden="true" />
      </button>
      {open ? createPortal(
        <>
          {bridge ? (
            <div
              className="menu-sub__bridge"
              aria-hidden="true"
              style={bridge}
              onMouseEnter={cancelClose}
              onMouseLeave={() => {
                setBridge(null)
                closeSoon()
              }}
            />
          ) : null}
          <div
            ref={panelRef}
            id={panelId}
            role="menu"
            aria-label={label}
            data-popover-parent={parentId}
            className="popover menu-sub__panel"
            style={{ width: 176, zIndex: 'calc(var(--z-floating) + 1)', visibility: 'hidden' }}
            onMouseEnter={() => {
              cancelClose()
              setBridge(null)
            }}
            onMouseLeave={closeSoon}
            onMouseMove={(event) => {
              pointer.current = { x: event.clientX, y: event.clientY }
            }}
            onKeyDown={(event) => {
              const panel = panelRef.current
              if (!panel) return
              if (event.key === 'ArrowLeft' || event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                closeSubmenu(true)
                return
              }
              if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
              event.preventDefault()
              event.stopPropagation()
              const buttons = [...panel.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
                .filter((button) => button.getClientRects().length > 0)
              if (!buttons.length) return
              const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
              const next =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? buttons.length - 1
                    : event.key === 'ArrowDown'
                      ? (index + 1 + buttons.length) % buttons.length
                      : (index - 1 + buttons.length) % buttons.length
              buttons[next].focus()
            }}
          >
            {children}
          </div>
        </>,
        document.body
      ) : null}
    </div>
  )
}
