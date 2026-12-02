import { app, screen, type BrowserWindow } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** The size and place of the window, as the user left them. */
export interface WindowState {
  width: number
  height: number
  x?: number
  y?: number
  maximized?: boolean
}

const MIN_WIDTH = 880
const MIN_HEIGHT = 572
export const WINDOW_MIN_WIDTH = MIN_WIDTH
export const WINDOW_MIN_HEIGHT = MIN_HEIGHT
const DEFAULT_WIDTH = 1480
const DEFAULT_HEIGHT = 940
const MIN_VISIBLE_TITLE_WIDTH = 80
const MIN_VISIBLE_TITLE_HEIGHT = 40
/** The largest size a harness may ask for: past this it is a typo, not a test. */
const HARNESS_MAX_SIZE = 8000

export interface WindowBounds {
  width: number
  height: number
  x?: number
  y?: number
}

export interface DisplayWorkArea {
  x: number
  y: number
  width: number
  height: number
}

function stateFile(): string {
  return path.join(app.getPath('userData'), 'window-state.json')
}

let cachedRead: { file: string; state: WindowState | null } | undefined

function read(): WindowState | null {
  const file = stateFile()
  if (cachedRead && cachedRead.file === file) return cachedRead.state
  try {
    if (!existsSync(file)) {
      cachedRead = { file, state: null }
      return null
    }
    const parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as WindowState
    // A process killed before its first frame can leave a zero-sized state
    // behind; clamping that to the minimum would open the next run as a tiny
    // window. Treat impossible sizes as no state so the default wins.
    if (
      typeof parsed.width !== 'number' ||
      typeof parsed.height !== 'number' ||
      !Number.isFinite(parsed.width) ||
      !Number.isFinite(parsed.height) ||
      parsed.width < MIN_WIDTH ||
      parsed.height < MIN_HEIGHT
    ) {
      cachedRead = { file, state: null }
      return null
    }
    cachedRead = { file, state: parsed }
    return parsed
  } catch {
    cachedRead = { file, state: null }
    return null
  }
}

function write(state: WindowState): void {
  try {
    const file = stateFile()
    mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
    renameSync(tmp, file)
    cachedRead = { file, state }
  } catch (error) {
    console.error('[pi-desktop] could not save the window state:', error)
  }
}

/**
 * The size and place for the next run.
 *
 * A window that was left on a screen that is not connected any more would
 * open out of sight, so a position that does not land on a display is
 * dropped and the window is opened where the system would put it anyway.
 */
export function initialBounds(): { width: number; height: number; x?: number; y?: number } {
  const state = read()
  if (!state) return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT }

  const width = Math.max(MIN_WIDTH, Math.round(state.width))
  const height = Math.max(MIN_HEIGHT, Math.round(state.height))
  const { x, y } = state
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isInteger(x) || !Number.isInteger(y)) {
    return { width, height }
  }

  // Even when the window body overlaps a display, the title bar must be reachable.
  const onScreen = screen.getAllDisplays().some(({ workArea }) =>
    x + MIN_VISIBLE_TITLE_WIDTH > workArea.x &&
    x + MIN_VISIBLE_TITLE_WIDTH <= workArea.x + workArea.width &&
    y >= workArea.y &&
    y + MIN_VISIBLE_TITLE_HEIGHT <= workArea.y + workArea.height
  )
  return onScreen ? { width, height, x, y } : { width, height }
}

/**
 * An explicit content size for a measurement harness, or `null`.
 *
 * `PI_DESKTOP_UI_SIZE=1480x940` pins the window the renderer regression suite
 * measures in. That suite checks geometry — a card against the box it rests on,
 * a chip against the bar it sits in — and a CI runner's desktop is smaller than
 * a reader's, so the default size is clamped by `fitBoundsToDisplay` and every
 * measurement shifts with the runner. The override is a deliberate request from
 * a harness, so it skips the clamp: what is measured is the renderer's viewport,
 * not how much of it fits on a screen nobody is looking at.
 *
 * Only the environment sets this; there is no user-facing control for it. A
 * value that cannot be a window size is ignored and the remembered size wins.
 */
export function harnessWindowSize(): WindowBounds | null {
  const raw = process.env.PI_DESKTOP_UI_SIZE?.trim()
  if (!raw) return null
  const match = /^(\d{2,5})\s*[x×]\s*(\d{2,5})$/i.exec(raw)
  if (!match) return null
  const width = Number(match[1])
  const height = Number(match[2])
  if (!Number.isInteger(width) || !Number.isInteger(height)) return null
  if (width < MIN_WIDTH || height < MIN_HEIGHT) return null
  if (width > HARNESS_MAX_SIZE || height > HARNESS_MAX_SIZE) return null
  return { width, height }
}

function targetWorkArea(bounds: WindowBounds): DisplayWorkArea | undefined {
  if (bounds.x !== undefined && bounds.y !== undefined && typeof screen.getDisplayMatching === 'function') {
    const matched = screen.getDisplayMatching({
      x: bounds.x,
      y: bounds.y,
      width: Math.max(1, Math.round(bounds.width)),
      height: Math.max(1, Math.round(bounds.height))
    })
    if (matched?.workArea) return matched.workArea
  }
  if (typeof screen.getPrimaryDisplay === 'function') {
    const primary = screen.getPrimaryDisplay()
    if (primary?.workArea) return primary.workArea
  }
  return screen.getAllDisplays?.()[0]?.workArea
}

/**
 * Fit initial or restored bounds inside the target display's work area.
 *
 * Keeps the default/restored size unchanged whenever it fits, while clamping
 * oversized windows (such as 1480x940 on a 1080p laptop at 125%/150% DPI, or
 * a window restored after disconnecting a larger monitor) so the taskbar and
 * title-bar controls stay reachable.
 */
export function fitBoundsToDisplay(
  bounds: WindowBounds,
  workArea?: DisplayWorkArea
): WindowBounds {
  const area = workArea ?? targetWorkArea(bounds)
  if (!area || area.width <= 0 || area.height <= 0) return { ...bounds }

  const maxWidth = Math.max(1, Math.floor(area.width))
  const maxHeight = Math.max(1, Math.floor(area.height))
  const minWidth = Math.min(MIN_WIDTH, maxWidth)
  const minHeight = Math.min(MIN_HEIGHT, maxHeight)
  const width = Math.max(minWidth, Math.min(Math.round(bounds.width), maxWidth))
  const height = Math.max(minHeight, Math.min(Math.round(bounds.height), maxHeight))

  if (bounds.x === undefined || bounds.y === undefined) {
    return { width, height }
  }
  const maxX = area.x + maxWidth - width
  const maxY = area.y + maxHeight - height
  const x = Math.min(Math.max(Math.round(bounds.x), area.x), maxX)
  const y = Math.min(Math.max(Math.round(bounds.y), area.y), maxY)
  return { width, height, x, y }
}

/** True when the window was left maximised. */
export function wasMaximized(): boolean {
  return read()?.maximized === true
}

/**
 * The size of the content area, in the same unit the window is created with.
 *
 * `getNormalBounds()` reports the outer frame, which on Windows includes the
 * title bar and a rounded border. Saving that number and passing it back as
 * the next window's `width`/`height` mixes the two units, and at fractional
 * display scaling the rounding makes the difference stack up on every launch.
 * The content bounds are the stable unit: `index.ts` re-asserts them with
 * `setContentSize()` after the frame has been resolved.
 */
function contentSize(window: BrowserWindow): { width: number; height: number } {
  // A minimised window reports 0x0 content; saving that would drop the size
  // the user left behind, and the next launch would fall back to the default.
  // The normal bounds are the size the window returns to, so they stand in.
  if (window.isMinimized()) {
    const normal = window.getNormalBounds()
    return { width: Math.max(MIN_WIDTH, normal.width), height: Math.max(MIN_HEIGHT, normal.height) }
  }
  if (!window.isMaximized() && !window.isFullScreen()) {
    const content = window.getContentBounds()
    return { width: content.width, height: content.height }
  }
  // While maximised `getContentBounds()` is the maximised screen, not the
  // state the window returns to. Subtract the frame from the normal bounds
  // instead (the frame delta is measured from the current window).
  const outer = window.getBounds()
  const content = window.getContentBounds()
  const normal = window.getNormalBounds()
  return {
    width: Math.max(MIN_WIDTH, normal.width - (outer.width - content.width)),
    height: Math.max(MIN_HEIGHT, normal.height - (outer.height - content.height))
  }
}

/**
 * Remember the size and place of the window.
 *
 * The write is debounced, because a drag sends a stream of move events and
 * every one of them would otherwise touch the disk.
 */
export function watchWindowState(window: BrowserWindow): void {
  let timer: NodeJS.Timeout | null = null
  // A maximised window reports the maximised content bounds. Keep the last
  // normal content size so closing while maximised does not overwrite the
  // size the window would return to.
  const previous = read()
  let lastContent = previous ? { width: previous.width, height: previous.height } : null
  if (!window.isMaximized() && !window.isFullScreen() && !window.isMinimized()) {
    lastContent = contentSize(window)
  }

  const snapshot = (): WindowState => {
    if (!window.isMaximized() && !window.isFullScreen() && !window.isMinimized()) {
      lastContent = contentSize(window)
    }
    const normal = window.getNormalBounds()
    const content = lastContent ?? contentSize(window)
    return {
      width: content.width,
      height: content.height,
      x: normal.x,
      y: normal.y,
      maximized: window.isMaximized()
    }
  }

  const save = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      if (window.isDestroyed()) return
      write(snapshot())
    }, 400)
  }

  window.on('resize', save)
  window.on('move', save)
  window.on('maximize', save)
  window.on('unmaximize', save)
  window.on('closed', () => {
    if (timer) clearTimeout(timer)
  })
  window.on('close', () => {
    if (timer) clearTimeout(timer)
    write(snapshot())
  })
}
