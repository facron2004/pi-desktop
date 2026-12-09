/**
 * The system tooltip is off inside this window.
 *
 * Chromium draws the OS bubble from a `title` on its own timer: it ignores the
 * theme, wraps nothing and cannot be dismissed. `components/HoverTip` answers a
 * hovering pointer with the app's own bubble instead, lifting the title while
 * the pointer rests there (`suppressNativeTitle`). Two doors were left open:
 *
 * - A subtree that mounts under a pointer that is already resting. No pointer
 *   event fires for it, so nothing lifts its title, and the OS bubble answers
 *   for a control the reader has not moved onto.
 * - A `<title>` child of an SVG. It is an element, not an attribute, so the
 *   attribute sweep never saw it — a Mermaid diagram carries one, and hovering
 *   the diagram showed the OS bubble over the app's own drawing.
 *
 * This guard closes both: it remembers where the pointer is, and whenever the
 * document changes under it, the title is lifted before the OS timer can answer.
 * A control whose only name was its title keeps the name in `aria-label`, so
 * lifting the tooltip never takes the control's name away.
 *
 * Nothing is disarmed while the pointer is outside the window, so the markup a
 * test or a screenshot reads at rest is the markup the components wrote.
 */
import { suppressNativeTitle, type TipAttrHost } from './hover-tip'

/** A pointer resting on the document, in client coordinates. Null outside. */
let resting: { x: number; y: number } | null = null

/** Anything a title, a name and a trim of visible text can be read from. */
export interface TipNameHost extends TipAttrHost {
  textContent: string | null
}

/**
 * Keep the control's name when the tooltip's title is lifted: an icon-only
 * button is named by its `title`, and a bubble is not an accessible name.
 */
export function keepControlName(el: TipNameHost): void {
  const title = el.getAttribute('title')
  if (!title) return
  if (el.getAttribute('aria-label')) return
  if (el.textContent?.trim()) return
  el.setAttribute('aria-label', title)
}

function disarmElement(el: Element): void {
  if (!(el instanceof HTMLElement)) return
  // The app's own bubbles are not tooltip hosts, whatever markup they carry.
  if (el.closest('.hover-tip, .sidebar-tip')) return
  if (!el.hasAttribute('title')) return
  keepControlName(el)
  suppressNativeTitle(el)
}

/**
 * An SVG's `<title>` is a tooltip too, and the diagram's own name: lift it into
 * `aria-label` before it goes, so a chart is still announced.
 */
function disarmSvgTitle(svg: SVGElement): void {
  const titles = [...svg.querySelectorAll('title')]
  if (titles.length === 0) return
  const text = titles
    .map((title) => title.textContent?.trim() ?? '')
    .filter(Boolean)
    .join(' · ')
  if (text && !svg.getAttribute('aria-label')) svg.setAttribute('aria-label', text)
  for (const title of titles) title.remove()
}

/** Lift whatever title the element under this point carries. */
function disarmUnder(x: number, y: number): void {
  const hit = document.elementFromPoint(x, y)
  if (!hit) return
  const host = hit.closest('[title]')
  if (host) disarmElement(host)
  const svg = hit.closest('svg')
  if (svg instanceof SVGElement) disarmSvgTitle(svg)
}

/**
 * Install the guard. Returns the cleanup, so a caller can unmount it.
 *
 * Tracking the pointer is free (two numbers), and the disarming walk only runs
 * when a mutation batch actually carries a title: a frame that re-renders a
 * streaming row without touching a `title` schedules nothing, so the layout the
 * hit test costs (`elementFromPoint`) is paid when a tooltip source appears, not
 * on every frame of a run.
 */
export function installNativeTooltipDisarm(win: Window = window): () => void {
  const doc = win.document
  let frame = 0

  const flush = () => {
    frame = 0
    if (resting) disarmUnder(resting.x, resting.y)
  }

  const schedule = () => {
    if (frame !== 0) return
    frame = win.requestAnimationFrame(flush)
  }

  // A pointer move only records where the pointer is; nothing is laid out for it.
  const track = (event: PointerEvent) => {
    resting = { x: event.clientX, y: event.clientY }
  }

  const clear = () => {
    resting = null
  }

  // A pointer leaving the window reports no related target; a pointer moving
  // between two controls reports the one it entered, which stays inside.
  const onPointerOut = (event: PointerEvent) => {
    if (!event.relatedTarget) clear()
  }

  /** Does this batch carry a tooltip source — a new title, or a new subtree with one? */
  const carriesTitle = (mutations: MutationRecord[]): boolean => {
    for (const mutation of mutations) {
      if (mutation.type === 'attributes') return true
      for (const node of mutation.addedNodes) {
        if (!(node instanceof Element)) continue
        if (node.hasAttribute('title')) return true
        if (node.querySelector('[title], title')) return true
      }
    }
    return false
  }

  const observer = new MutationObserver((mutations) => {
    if (!resting) return
    if (!carriesTitle(mutations)) return
    schedule()
  })
  observer.observe(doc.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['title']
  })

  doc.addEventListener('pointermove', track, true)
  doc.addEventListener('pointerover', track, true)
  doc.addEventListener('pointerout', onPointerOut, true)
  win.addEventListener('blur', clear)

  return () => {
    observer.disconnect()
    if (frame !== 0) win.cancelAnimationFrame(frame)
    frame = 0
    resting = null
    doc.removeEventListener('pointermove', track, true)
    doc.removeEventListener('pointerover', track, true)
    doc.removeEventListener('pointerout', onPointerOut, true)
    win.removeEventListener('blur', clear)
  }
}
