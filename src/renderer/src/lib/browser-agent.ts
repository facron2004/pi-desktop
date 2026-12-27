import type { BrowserTargetBox } from '@shared/types'

/**
 * The Browser pane's presence hint.
 *
 * The `browser` tool drives whatever page the panel is showing, and a page that
 * changes under the reader's eyes with no sign of who changed it reads as the
 * app moving on its own. Two marks answer that: the pane breathes while the
 * agent is working in it, and each action flashes a ring where it landed.
 *
 * The numbers and the arithmetic live here; the component owns the markup and
 * `styles/browser-and-images.css` owns the ink.
 */

/** How long a ring stays on screen after the action that drew it. */
export const BROWSER_AGENT_FLASH_MS = 1200

/**
 * How long the pane stays lit after the last action.
 *
 * Actions arrive in bursts — click, type, click — with the model thinking in
 * between. A tail longer than that gap keeps a pane glowing after the agent has
 * moved on; a shorter one makes one visit read as several. Five seconds covers
 * the next step in the same page without outliving the work.
 */
export const BROWSER_AGENT_TAIL_MS = 5_000

/** One ring, placed in the panel's own pixels. */
export interface AgentRingPlacement {
  left: number
  top: number
  width: number
  height: number
  /** The chip sits above the ring unless the target is too close to the top. */
  chip: 'above' | 'below'
}

/** How much room above a ring the chip needs before it leaves the view. */
const CHIP_ROOM = 34

/**
 * Turn the page's box into the ring's.
 *
 * The page reports CSS pixels in its own viewport and the pane draws in its
 * own: a zoomed `<webview>` scales the guest, so the same rect times the zoom
 * the pane applied is where the element sits on screen. The ring is never
 * smaller than 8px — a 1px-tall inline element is still something the agent
 * touched, and a hairline is not findable.
 */
export function agentRingPlacement(target: BrowserTargetBox, zoom: number): AgentRingPlacement {
  const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1
  const top = target.y * scale
  return {
    left: target.x * scale,
    top,
    width: Math.max(target.width * scale, 8),
    height: Math.max(target.height * scale, 8),
    chip: top < CHIP_ROOM ? 'below' : 'above'
  }
}

/**
 * The sentence a ring's chip carries, or `null` for an action with no target.
 *
 * These are `t()` keys, not text: the call site translates them, and every one
 * has a reading in the zh-CN map (`tests/browser-agent-hint.test.ts` holds it).
 */
export function agentActionChip(action: string): string | null {
  switch (action) {
    case 'click':
      return 'Pi is clicking'
    case 'type':
      return 'Pi is typing'
    case 'press':
      return 'Pi is pressing a key'
    default:
      return null
  }
}
