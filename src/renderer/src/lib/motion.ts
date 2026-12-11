/**
 * Whether the app should keep still.
 *
 * The app animates a lot — cards rise, turns flash, the view scrolls
 * smoothly — and all of it is decoration that can go when the system says so.
 * The Appearance page can also ask for it directly, for a reader whose OS does
 * not offer the switch; `applyAppearance` sets this flag from that setting.
 */
let forcedReducedMotion = false

export function setForcedReducedMotion(value: boolean): void {
  forcedReducedMotion = value === true
}

export function prefersReducedMotion(): boolean {
  if (forcedReducedMotion) return true
  if (typeof window === 'undefined' || !window.matchMedia) return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** The scrolling behaviour to use: smooth, unless motion is unwelcome. */
export function scrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? 'auto' : 'smooth'
}
