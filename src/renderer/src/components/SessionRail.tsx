import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Turn } from '../lib/turns'
import type { UserItem } from '../lib/thread'
import { useT } from '../lib/i18n'
import '../styles/session-rail.css'

const MAX_SESSION_RAIL_PREVIEW_CHARS = 240
const MAX_SESSION_RAIL_PREVIEW_BLOCKS = 128
const SESSION_RAIL_MARKER_HEIGHT = 24

interface SessionRailProps {
  turns: (Turn & { user: UserItem })[]
  activeTurn: Turn & { user: UserItem }
  activeTurnId: string | null
  onSelect: (turnId: string) => void
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function oneLinePreview(text: string, truncated = false): string {
  const normalized = oneLine(text.slice(0, MAX_SESSION_RAIL_PREVIEW_CHARS + 1))
  if (!normalized) return ''
  if (truncated || normalized.length > MAX_SESSION_RAIL_PREVIEW_CHARS) {
    return `${normalized.slice(0, MAX_SESSION_RAIL_PREVIEW_CHARS).trimEnd()}…`
  }
  return normalized
}

const responsePreviewCache = new WeakMap<Turn, string>()

function responsePreview(turn: Turn): string {
  const cached = responsePreviewCache.get(turn)
  if (cached !== undefined) return cached
  let text = ''
  let inspectedBlocks = 0
  let truncated = false

  for (const assistant of turn.assistants) {
    for (const block of assistant.blocks) {
      inspectedBlocks += 1
      if (inspectedBlocks > MAX_SESSION_RAIL_PREVIEW_BLOCKS) {
        truncated = true
        break
      }
      if (block.type !== 'text' || !block.text) continue

      const separator = text ? ' ' : ''
      const available = MAX_SESSION_RAIL_PREVIEW_CHARS + 1 - text.length - separator.length
      if (available <= 0) {
        truncated = true
        break
      }
      const part = block.text.slice(0, available)
      text += separator + part
      if (part.length < block.text.length) {
        truncated = true
        break
      }
    }
    if (truncated) break
  }

  const preview = oneLinePreview(text, truncated)
  responsePreviewCache.set(turn, preview)
  return preview
}

interface MarkerProps {
  turn: Turn & { user: UserItem }
  index: number
  active: boolean
  /** The rail is one keyboard stop: only the reader's current tick takes it. */
  tabStop: boolean
  fixedPopup: boolean
  onSelect: (turnId: string) => void
}

/**
 * One tick on the rail.
 *
 * A streamed delta rebuilds only the live turn object; every finished turn is
 * the same reference, so its marker stays untouched while another answer is
 * being written. Tooltip text is bounded to keep a long live answer cheap.
 */
const SessionRailMarker = memo(function SessionRailMarker({
  turn,
  index,
  active,
  tabStop,
  fixedPopup,
  onSelect
}: MarkerProps) {
  const t = useT()
  const prompt = useMemo(
    () => oneLinePreview(
      turn.user.text,
      turn.user.text.length > MAX_SESSION_RAIL_PREVIEW_CHARS
    ) || t('Untitled session'),
    [turn.user, t]
  )
  const tooltipId = useId()
  // Every tick stays keyboard-accessible. Only hovered or focused ticks
  // need the response preview and the popup's three extra elements.
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const open = hovered || focused
  const response = open ? responsePreview(turn) : ''
  const [popupCoords, setPopupCoords] = useState<{ left: number; top: number } | null>(null)
  const placePopup = useCallback((element: HTMLElement) => {
    if (!fixedPopup) return
    const rect = element.getBoundingClientRect()
    setPopupCoords({
      left: Math.round(rect.right + 8),
      top: Math.round(Math.min(window.innerHeight - 24, Math.max(24, rect.top + rect.height / 2)))
    })
  }, [fixedPopup])

  return (
    <button
      type="button"
      className="session-rail__marker"
      data-rail-marker
      tabIndex={tabStop ? 0 : -1}
      data-active={active || undefined}
      aria-label={`${index + 1}: ${prompt}`}
      aria-current={active ? 'location' : undefined}
      aria-describedby={open ? tooltipId : undefined}
      onMouseEnter={(event) => {
        setHovered(true)
        placePopup(event.currentTarget)
      }}
      onMouseLeave={() => setHovered(false)}
      onFocus={(event) => {
        setFocused(true)
        placePopup(event.currentTarget)
      }}
      onBlur={() => setFocused(false)}
      onClick={() => onSelect(turn.id)}
    >
      <span
        className="session-rail__tick"
        style={{ animationDelay: `${(index % 8) * 75}ms` }}
        aria-hidden="true"
      />
      {open ? <span
        className="session-rail__popup"
        id={tooltipId}
        role="tooltip"
        style={
          fixedPopup && popupCoords
            ? { position: 'fixed', left: `${popupCoords.left}px`, top: `${popupCoords.top}px` }
            : undefined
        }
      >
        <span className="session-rail__prompt">{prompt}</span>
        {response ? <span className="session-rail__response">{response}</span> : null}
      </span> : null}
    </button>
  )
})

type SessionRailHistoryProps = Pick<SessionRailProps, 'turns' | 'activeTurnId' | 'onSelect'> & {
  /** Index of the tick that owns the rail's single Tab stop. */
  stopIndex: number
  fixedPopup: boolean
}

const SessionRailHistory = memo(function SessionRailHistory({
  turns,
  activeTurnId,
  onSelect,
  stopIndex,
  fixedPopup
}: SessionRailHistoryProps) {
  return <>
    {turns.slice(0, -1).map((turn, index) => (
      <SessionRailMarker
        key={turn.id}
        turn={turn}
        index={index}
        active={turn.id === activeTurnId}
        tabStop={index === stopIndex}
        fixedPopup={fixedPopup}
        onSelect={onSelect}
      />
    ))}
  </>
}, (previous, next) =>
  previous.turns === next.turns &&
  previous.activeTurnId === next.activeTurnId &&
  previous.stopIndex === next.stopIndex &&
  previous.fixedPopup === next.fixedPopup &&
  previous.onSelect === next.onSelect
)

function scrollTrackToMarker(track: HTMLElement | null, marker: HTMLElement | null) {
  if (!track || !marker) return
  const top = marker.offsetTop
  const bottom = top + marker.offsetHeight
  if (top < track.scrollTop) {
    track.scrollTop = top
  } else if (bottom > track.scrollTop + track.clientHeight) {
    track.scrollTop = bottom - track.clientHeight
  }
}

export const SessionRail = memo(
  function SessionRail({ turns, activeTurn, activeTurnId, onSelect }: SessionRailProps) {
    const t = useT()
    const railRef = useRef<HTMLElement>(null)
    const trackRef = useRef<HTMLDivElement>(null)
    const [overflowing, setOverflowing] = useState(false)
    const railHeight = turns.length * SESSION_RAIL_MARKER_HEIGHT
    // One Tab stop for the whole rail: the reader's current turn, or the first
    // tick when nothing is marked. Arrows move it with the keyboard.
    const stopIndex = Math.max(0, turns.findIndex((turn) => turn.id === activeTurnId))

    useLayoutEffect(() => {
      const rail = railRef.current
      const track = trackRef.current
      if (!rail || !track) return
      const update = () => {
        setOverflowing(track.scrollHeight > rail.clientHeight + 1)
      }
      update()
      if (typeof ResizeObserver === 'undefined') return
      const observer = new ResizeObserver(update)
      observer.observe(rail)
      observer.observe(track)
      return () => observer.disconnect()
    }, [turns.length])

    useEffect(() => {
      if (!overflowing) return
      const track = trackRef.current
      const activeMarker = track?.querySelector<HTMLElement>('[data-active="true"]') ?? null
      scrollTrackToMarker(track, activeMarker)
    }, [overflowing, activeTurnId, turns.length])

    return (
      <aside
        ref={railRef}
        className="session-rail"
        data-overflowing={overflowing || undefined}
        aria-label={t('Turns')}
        style={{ height: `min(${railHeight}px, 50%)` }}
        onKeyDown={(event) => {
          // The rail is one vertical keyboard column: the arrows walk its
          // turn ticks, Home/End jump to the ends. Each tick is a button, so
          // Enter still jumps to that turn.
          if (event.altKey || event.ctrlKey || event.metaKey) return
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
          const target = event.target
          if (!(target instanceof HTMLElement) || !target.matches('[data-rail-marker]')) return
          const markers = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-rail-marker]')]
          const index = markers.indexOf(target)
          if (index < 0) return
          event.preventDefault()
          const move = (next: HTMLElement | undefined) => {
            if (!next || next === target) return
            target.tabIndex = -1
            next.tabIndex = 0
            if (overflowing) scrollTrackToMarker(trackRef.current, next)
            next.focus({ preventScroll: true })
          }
          if (event.key === 'Home') {
            move(markers[0])
          } else if (event.key === 'End') {
            move(markers[markers.length - 1])
          } else if (event.key === 'ArrowDown') {
            if (index < markers.length - 1) move(markers[index + 1])
          } else if (index > 0) {
            move(markers[index - 1])
          }
        }}
      >
        <div ref={trackRef} className="session-rail__track">
          <SessionRailHistory
            turns={turns}
            activeTurnId={activeTurnId}
            onSelect={onSelect}
            stopIndex={stopIndex}
            fixedPopup={overflowing}
          />
          <SessionRailMarker
            turn={activeTurn}
            index={turns.length - 1}
            active={activeTurn.id === activeTurnId}
            tabStop={stopIndex === turns.length - 1}
            fixedPopup={overflowing}
            onSelect={onSelect}
          />
        </div>
      </aside>
    )
  },
  (previous, next) =>
    previous.turns === next.turns &&
    previous.activeTurnId === next.activeTurnId &&
    previous.onSelect === next.onSelect &&
    (previous.activeTurn === next.activeTurn ||
      (previous.activeTurn.id === next.activeTurn.id &&
        previous.activeTurn.user === next.activeTurn.user &&
        responsePreview(previous.activeTurn) === responsePreview(next.activeTurn)))
)
