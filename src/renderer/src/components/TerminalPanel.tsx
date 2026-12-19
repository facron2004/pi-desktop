import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type MutableRefObject
} from 'react'
import { Copy, Eraser, Plus, RotateCcw, SquareTerminal, X } from 'lucide-react'
import { Terminal as XTerm, type ILink } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { terminalFontSize } from '../lib/terminal-font'
import { MAX_TERMINAL_SESSIONS, type TerminalDataPayload } from '@shared/types'
import { EarlyTerminalExits } from '../lib/terminal-startup'
import { errorText } from '../lib/ipc-error'
import {
  buildTerminalTheme,
  findTerminalUrlMatches,
  formatTerminalTabDisplays,
  terminalMinimumContrastRatio
} from '../lib/terminal-theme'
import { openResolvedUrl } from '../lib/open-link'
import { useAppStore } from '../store/useAppStore'
import { useIsDark } from '../lib/theme'
import { translate, useT } from '../lib/i18n'
import { tabIndexAfterClose } from '../lib/tab-focus'
import '@xterm/xterm/css/xterm.css'
import '../styles/terminal.css'

const MIN_TERMINAL_HEIGHT = 160
/** The drawer may not swallow the conversation above it. */
const MAX_TERMINAL_HEIGHT_RATIO = 0.65
const RESIZE_STEP = 16

export interface TerminalGridSize {
  cols: number
  rows: number
}

/**
 * The grid a PTY still has to be told about, or null when it already knows it.
 *
 * `previous` is what the PTY was last told — at `create`, that is the size sent
 * with the request, not whatever the element measures when the answer lands.
 * A resize between the two moved the screen but had no session to reach, so
 * the answer has to send that grid once. A non-positive measurement is the
 * panel before its first layout, which is not a size at all.
 */
export function nextPtySize(
  previous: TerminalGridSize | null,
  cols: number,
  rows: number
): TerminalGridSize | null {
  if (cols <= 0 || rows <= 0) return null
  if (previous && previous.cols === cols && previous.rows === rows) return null
  return { cols, rows }
}

function clampHeight(value: number): number {
  const max = Math.round(window.innerHeight * MAX_TERMINAL_HEIGHT_RATIO)
  return Math.max(MIN_TERMINAL_HEIGHT, Math.min(max, Math.round(value)))
}

function defaultTerminalHeight(): number {
  return clampHeight(window.innerHeight / 3)
}

function cssValue(name: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback
  const value = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return value || fallback
}


/** The terminal follows the app's canvas, resolved to concrete xterm-safe colors. */
function terminalTheme(isDark: boolean) {
  return buildTerminalTheme(isDark)
}

/** A command handed to the terminal from somewhere else in the app. */
export interface TerminalRunRequest {
  command: string
  /** The workspace visible when the command was handed over. Empty means projectless. */
  cwd: string
  /** Bumped for every hand-off, so the same command twice still runs twice. */
  seq: number
}

export interface TerminalPaneHandle {
  /** The whole visible buffer, for the copy action. */
  copySelection(): string
  clear(): void
  restart(): void
  focus(): void
  canAcceptCommand(): boolean
}

interface TerminalPaneProps {
  active: boolean
  cwd: string
  shell: string
  request?: TerminalRunRequest | null
  onRequestHandled: (seq: number) => void
  /** The shell name, once the PTY reports it, for the tab label. */
  onLabel: (label: string) => void
  skipAutoFocusRef: MutableRefObject<boolean>
}

/**
 * One real shell on one PTY, with its own xterm screen.
 *
 * Each tab keeps its own pane alive while another tab is in front, so the
 * scrollback of a terminal survives a switch instead of being replayed into a
 * shared screen. The pane owns nothing but its own process and viewport.
 */
const TerminalPane = forwardRef<TerminalPaneHandle, TerminalPaneProps>(function TerminalPane(
  { active, cwd, shell, request, onRequestHandled, onLabel, skipAutoFocusRef },
  ref
) {
  const t = useT()
  const isDark = useIsDark()
  const themePreset = useAppStore((state) => state.settings.themePreset)
  const accentColor = useAppStore((state) => state.settings.accentColor)
  const customBg = useAppStore((state) => state.settings.customBg)
  const customFg = useAppStore((state) => state.settings.customFg)
  const themeTone = useAppStore((state) => state.settings.themeTone)
  const fontScale = useAppStore((state) => state.settings.fontScale)
  const terminalFontSizeSetting = useAppStore((state) => state.settings.terminalFontSize)

  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<XTerm | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const sessionRef = useRef<string | null>(null)
  const pendingOutputRef = useRef(new Map<string, TerminalDataPayload[]>())
  const pendingRequestRef = useRef<TerminalRunRequest | null>(null)
  const handledRequestRef = useRef(0)
  const unavailableRef = useRef(false)
  const activeRef = useRef(active)
  activeRef.current = active
  const lastSizeRef = useRef<{ cols: number; rows: number } | null>(null)
  const onLabelRef = useRef(onLabel)
  onLabelRef.current = onLabel

  const [exited, setExited] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  // True until this session's shell exists. A restart clears the screen before
  // the new process answers, so the wait has to be said out loud.
  const [starting, setStarting] = useState(true)
  const [restartKey, setRestartKey] = useState(0)
  const [menu, setMenu] = useState<{ x: number; y: number; selection: string } | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  const closeMenu = useCallback((refocus: boolean) => {
    setMenu(null)
    if (refocus) termRef.current?.focus()
  }, [])

  // A context menu owns the keyboard while it is up: Escape hands the keyboard
  // back to the shell, and Tab, outside focus, or a click elsewhere closes it.
  useEffect(() => {
    if (!menu) return
    const onPointerDown = (event: PointerEvent) => {
      if (menuRef.current?.contains(event.target as Node)) return
      closeMenu(false)
    }
    const onFocusIn = (event: FocusEvent) => {
      if (menuRef.current?.contains(event.target as Node)) return
      closeMenu(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Tab') {
        event.preventDefault()
        closeMenu(true)
        return
      }
      if (event.key !== 'Escape') return
      event.preventDefault()
      closeMenu(true)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('focusin', onFocusIn, true)
    document.addEventListener('keydown', onKeyDown)
    const frame = requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLElement>('.terminal__menu-item:not([disabled])')?.focus()
    })
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('focusin', onFocusIn, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [menu, closeMenu])

  const copyText = useCallback(
    (text: string) => {
      if (!text.trim()) return
      navigator.clipboard.writeText(text).then(
        () => useAppStore.getState().showToast(translate('Copied to clipboard', useAppStore.getState().settings.language)),
        () =>
          useAppStore.getState().showToast(
            translate('The clipboard is not available', useAppStore.getState().settings.language),
            'error'
          )
      )
    },
    []
  )

  const pasteText = useCallback(() => {
    if (unavailableRef.current) return
    navigator.clipboard.readText().then(
      (text) => {
        if (text && !unavailableRef.current) termRef.current?.paste(text)
      },
      () =>
        useAppStore.getState().showToast(
          translate('The clipboard is not available', useAppStore.getState().settings.language),
          'error'
        )
    )
  }, [])

  useImperativeHandle(
    ref,
    () => ({
      copySelection() {
        const term = termRef.current
        if (!term) return ''
        term.selectAll()
        const text = term.getSelection()
        term.clearSelection()
        return text
      },
      clear() {
        termRef.current?.clear()
        termRef.current?.focus()
      },
      restart() {
        setRestartKey((value) => value + 1)
      },
      focus() {
        termRef.current?.focus()
      },
      canAcceptCommand() {
        return !unavailableRef.current
      }
    }),
    []
  )

  const completeRequest = useCallback((seq: number, sent: boolean) => {
    if (!sent) {
      const { settings, showToast } = useAppStore.getState()
      showToast(translate('Could not send the command to the terminal', settings.language), 'error')
    }
    onRequestHandled(seq)
  }, [onRequestHandled])

  const sendRequest = useCallback((id: string, request: TerminalRunRequest) => {
    void window.pi.terminal.write(id, `${request.command.trim()}\r`).then(
      (sent) => completeRequest(request.seq, sent),
      () => completeRequest(request.seq, false)
    )
  }, [completeRequest])

  const resizePty = useCallback((id: string | null, cols: number, rows: number) => {
    if (!id) return
    const next = nextPtySize(lastSizeRef.current, cols, rows)
    if (!next) return
    lastSizeRef.current = next
    void window.pi.terminal.resize(id, next.cols, next.rows)
  }, [])

  // Create the shell and the screen together. The xterm instance is created
  // first so the first PTY write already knows the viewport size.
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    setExited(null)
    setError(null)
    setStarting(true)
    pendingOutputRef.current.clear()
    unavailableRef.current = false

    const initialSettings = useAppStore.getState().settings
    const term = new XTerm({
      allowTransparency: false,
      cursorBlink: true,
      convertEol: false,
      scrollback: 8000,
      fontFamily: cssValue('--font-mono', 'Consolas, monospace'),
      fontSize: terminalFontSize(initialSettings.fontScale, initialSettings.terminalFontSize),
      // MCode's terminal role is 12/14.4, i.e. a 1.2 line box.
      lineHeight: 1.2,
      minimumContrastRatio: terminalMinimumContrastRatio(initialSettings.themeTone === 'contrast'),
      theme: terminalTheme(isDark)
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(container)
    try {
      fit.fit()
    } catch {
      /* the panel may be measured before its first layout */
    }
    termRef.current = term
    fitRef.current = fit

    const linkProvider = term.registerLinkProvider({
      provideLinks(bufferLineNumber, callback) {
        const line = term.buffer.active.getLine(bufferLineNumber - 1)
        if (!line) {
          callback(undefined)
          return
        }
        const text = line.translateToString(true)
        const urlMatches = findTerminalUrlMatches(text)
        if (urlMatches.length === 0) {
          callback(undefined)
          return
        }
        // Map string character offsets to 1-based terminal cell columns so
        // wide CJK glyphs before a URL keep the clickable highlight aligned.
        const colByOffset: number[] = []
        for (let col = 0; col < line.length; col += 1) {
          const cell = line.getCell(col)
          if (!cell || cell.getWidth() === 0) continue
          const chars = cell.getChars() || ' '
          for (let k = 0; k < chars.length; k += 1) colByOffset.push(col + 1)
        }
        const links: ILink[] = urlMatches.map((item) => {
          const startX = colByOffset[item.start] ?? item.start + 1
          const endX = colByOffset[item.end - 1] ?? item.end
          return {
            text: item.url,
            range: {
              start: { x: startX, y: bufferLineNumber },
              end: { x: Math.max(startX, endX), y: bufferLineNumber }
            },
            activate(event, uri) {
              const mac = useAppStore.getState().info?.platform === 'darwin'
              if (!(mac ? event.metaKey : event.ctrlKey)) return
              openResolvedUrl(uri)
            }
          }
        })
        callback(links)
      }
    })

    // A terminal has to be copyable without a pointer. Ctrl+Shift+C (Cmd+C on
    // macOS) copies the selection and never reaches the shell; with nothing
    // selected the key keeps its shell meaning, so Ctrl+C still interrupts.
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true
      const { info, settings, showToast } = useAppStore.getState()
      const mac = info?.platform === 'darwin'
      // Shift+PageUp/PageDown is xterm's own scrollback. The top and the bottom
      // of a long buffer had no key at all: Ctrl+Shift+Home / End jump there,
      // and come back to the prompt, without sending the shell a cursor key.
      if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey) {
        if (event.key === 'Home') {
          term.scrollToTop()
          return false
        }
        if (event.key === 'End') {
          term.scrollToBottom()
          return false
        }
      }
      // An explicit paste chord, beside the shell's own Ctrl+V. preventDefault
      // stops the browser from firing a second paste event, which would insert
      // the text twice.
      const paste = mac
        ? event.metaKey && event.shiftKey && !event.ctrlKey && !event.altKey
        : event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey
      if (paste && event.key.toLowerCase() === 'v') {
        event.preventDefault()
        if (unavailableRef.current) return false
        navigator.clipboard.readText().then(
          (text) => {
            if (text && !unavailableRef.current) term.paste(text)
          },
          () =>
            showToast(translate('The clipboard is not available', settings.language), 'error')
        )
        return false
      }
      if (event.key.toLowerCase() !== 'c') return true
      const copy = mac
        ? event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
        : event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey
      if (!copy) return true
      const selected = term.getSelection()
      if (!selected) return true
      navigator.clipboard.writeText(selected).then(
        () => showToast(translate('Copied to clipboard', settings.language)),
        () =>
          showToast(
            translate('The clipboard is not available', settings.language),
            'error'
          )
      )
      return false
    })

    let disposed = false
    // xterm measures its cell box when it opens. With JetBrains Mono loading
    // asynchronously the first measure would keep the fallback metrics, so
    // re-fit once the face is ready.
    void document.fonts.ready.then(() => {
      if (disposed) return
      try {
        fit.fit()
      } catch {
        /* the panel may no longer be laid out */
      }
      term.refresh(0, term.rows - 1)
      // The face's real metrics moved the grid; a shell created before the
      // font loaded is still laying its lines out for the fallback's cells.
      resizePty(sessionRef.current, term.cols, term.rows)
    })
    let resizeFrame = 0
    // Only the window between the mount and our own `create` resolving may
    // buffer unknown-id output. Key it by session so a sibling terminal's
    // banner cannot be painted here.
    let awaitingCreate = true
    const pendingExits = new EarlyTerminalExits()

    const offData = window.pi.terminal.onData((payload) => {
      const { id, data, sequence } = payload
      if (id === sessionRef.current) {
        term.write(data, () => window.pi.terminal.acknowledgeOutput(id, sequence))
      } else if (awaitingCreate && sessionRef.current === null) {
        // The banner can arrive before `create` resolves; keep it for the
        // moment the id becomes known instead of dropping the first prompt.
        const pending = pendingOutputRef.current.get(id) ?? []
        pending.push(payload)
        pendingOutputRef.current.set(id, pending)
      }
    })
    const offExit = window.pi.terminal.onExit((payload) => {
      if (payload.id === sessionRef.current) {
        sessionRef.current = null
        lastSizeRef.current = null
        unavailableRef.current = true
        setExited(payload.exitCode)
      } else if (awaitingCreate && sessionRef.current === null) {
        pendingExits.record(payload)
      }
    })
    const offBinary = term.onBinary((data) => {
      const id = sessionRef.current
      if (id) void window.pi.terminal.write(id, data)
    })
    const offInput = term.onData((data) => {
      const id = sessionRef.current
      if (id) void window.pi.terminal.write(id, data)
    })

    const resize = () => {
      if (disposed) return
      try {
        fit.fit()
      } catch {
        return
      }
      const id = sessionRef.current
      resizePty(id, term.cols, term.rows)
    }
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(resizeFrame)
      resizeFrame = requestAnimationFrame(resize)
    })
    observer.observe(container)

    // The grid this create hands the PTY. A resize between the request and its
    // answer moved the screen with no session to reach, so the PTY knows this
    // size, not whatever the element measures by the time the answer lands.
    const createSize: TerminalGridSize = { cols: term.cols, rows: term.rows }
    void window.pi.terminal
      .create({ ...createSize, cwd, shell })
      .then((info) => {
        awaitingCreate = false
        if (!disposed) setStarting(false)
        if (disposed) {
          void window.pi.terminal.kill(info.id)
          return
        }
        const earlyExit = pendingExits.takeFor(info.id)
        sessionRef.current = earlyExit ? null : info.id
        lastSizeRef.current = earlyExit ? null : createSize
        unavailableRef.current = earlyExit !== undefined
        onLabelRef.current(info.shell)
        if (earlyExit) setExited(earlyExit.exitCode)
        // Give the PTY the grid the reader is looking at now; the identical
        // case is a no-op because the sizes match.
        if (!earlyExit) resizePty(info.id, term.cols, term.rows)
        const pendingOutput = pendingOutputRef.current.get(info.id) ?? []
        pendingOutputRef.current.clear()
        for (const payload of pendingOutput) {
          term.write(payload.data, () =>
            window.pi.terminal.acknowledgeOutput(payload.id, payload.sequence)
          )
        }
        const pending = pendingRequestRef.current
        if (pending) {
          pendingRequestRef.current = null
          if (earlyExit) completeRequest(pending.seq, false)
          else sendRequest(info.id, pending)
        }
        // A pointer that opened or switched a terminal hands it the keyboard;
        // only a keyboard navigation (arrows inside the tab strip) keeps the
        // focus on the tab it moved to.
        if (activeRef.current && !skipAutoFocusRef.current) {
          term.focus()
        }
      })
      .catch((failure: unknown) => {
        awaitingCreate = false
        if (!disposed) setStarting(false)
        if (disposed) return
        unavailableRef.current = true
        const pending = pendingRequestRef.current
        pendingRequestRef.current = null
        if (pending) completeRequest(pending.seq, false)
        const message = errorText(failure)
        // Keep one actionable error in the terminal instead of duplicating the
        // native backend message in a toast over the panel controls.
        setError(message)
      })

    return () => {
      disposed = true
      awaitingCreate = false
      cancelAnimationFrame(resizeFrame)
      observer.disconnect()
      offData()
      offExit()
      offBinary.dispose()
      offInput.dispose()
      linkProvider.dispose()
      const id = sessionRef.current
      sessionRef.current = null
      lastSizeRef.current = null
      if (id) void window.pi.terminal.kill(id)
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
  }, [cwd, shell, restartKey, completeRequest, resizePty, sendRequest, skipAutoFocusRef])

  // The app theme, preset, custom colors, or contrast tone can change without restarting the shell.
  useEffect(() => {
    const term = termRef.current
    if (!term) return
    term.options.theme = terminalTheme(isDark)
    term.options.minimumContrastRatio = terminalMinimumContrastRatio(themeTone === 'contrast')
    term.refresh(0, term.rows - 1)
  }, [isDark, themePreset, accentColor, customBg, customFg, themeTone])

  // Sync terminal font size with Settings -> Font scale (or its own override)
  // and inform the PTY of the new grid.
  useEffect(() => {
    const term = termRef.current
    if (!term) return
    const nextSize = terminalFontSize(fontScale, terminalFontSizeSetting)
    if (term.options.fontSize === nextSize) return
    term.options.fontSize = nextSize
    try {
      fitRef.current?.fit()
    } catch {
      return
    }
    const id = sessionRef.current
    resizePty(id, term.cols, term.rows)
  }, [fontScale, terminalFontSizeSetting, resizePty])

  // A hidden pane measured 0×0; when it comes back in front it has to learn its
  // real size and take the keyboard again.
  useEffect(() => {
    if (!active) return
    const frame = requestAnimationFrame(() => {
      try {
        fitRef.current?.fit()
      } catch {
        return
      }
      const term = termRef.current
      if (!term) return
      // The activation effect runs for a pointer that picked this terminal as
      // well as for a keyboard switch: only the latter asks to keep the tab
      // strip's focus (`skipAutoFocusRef`), so a click lands the caret in the
      // shell rather than on the button it pressed.
      const keepTabFocus = skipAutoFocusRef.current
      skipAutoFocusRef.current = false
      if (!keepTabFocus) term.focus()
      const id = sessionRef.current
      resizePty(id, term.cols, term.rows)
    })
    return () => cancelAnimationFrame(frame)
  }, [active, resizePty, skipAutoFocusRef])

  // A command handed over from the transcript is typed into the shell.
  useEffect(() => {
    if (!request || request.seq === handledRequestRef.current) return
    handledRequestRef.current = request.seq
    if (unavailableRef.current) {
      completeRequest(request.seq, false)
      return
    }
    const id = sessionRef.current
    if (!id) {
      pendingRequestRef.current = request
      return
    }
    termRef.current?.focus()
    sendRequest(id, request)
  }, [request, completeRequest, sendRequest])

  return (
    <div
      className="terminal__pane-body"
      onContextMenu={(event) => {
        const term = termRef.current
        if (!term) return
        event.preventDefault()
        const rect = event.currentTarget.getBoundingClientRect()
        setMenu({
          x: Math.max(0, Math.min(event.clientX - rect.left, rect.width - 168)),
          y: Math.max(0, Math.min(event.clientY - rect.top, rect.height - 104)),
          selection: term.getSelection()
        })
      }}
    >
      <div className="terminal__xterm" ref={containerRef} />
      {menu ? (
        <div
          ref={menuRef}
          className="terminal__menu"
          role="menu"
          aria-label={t('Terminal actions')}
          style={{ left: menu.x, top: menu.y }}
          onKeyDown={(event) => {
            const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End']
            if (!keys.includes(event.key)) return
            const items = [
              ...(menuRef.current?.querySelectorAll<HTMLElement>(
                '.terminal__menu-item:not([disabled])'
              ) ?? [])
            ]
            if (items.length === 0) return
            event.preventDefault()
            const index = items.indexOf(document.activeElement as HTMLElement)
            const next =
              event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? items.length - 1
                  : event.key === 'ArrowDown'
                    ? (index + 1) % items.length
                    : (index - 1 + items.length) % items.length
            items[next]?.focus()
          }}
        >
          <button
            type="button"
            role="menuitem"
            className="terminal__menu-item"
            disabled={!menu.selection.trim()}
            onClick={() => {
              copyText(menu.selection)
              closeMenu(true)
            }}
          >
            {t('Copy')}
          </button>
          <button
            type="button"
            role="menuitem"
            className="terminal__menu-item"
            disabled={exited !== null || error !== null}
            onClick={() => {
              pasteText()
              closeMenu(true)
            }}
          >
            {t('Paste')}
          </button>
          <button
            type="button"
            role="menuitem"
            className="terminal__menu-item"
            onClick={() => {
              termRef.current?.clear()
              closeMenu(true)
            }}
          >
            {t('Clear')}
          </button>
        </div>
      ) : null}
      {starting && !error && exited === null ? (
        <div className="terminal__overlay" role="status">
          <span className="spinner" aria-hidden="true" />
          <span className="terminal__notice-title">{t('Starting the terminal…')}</span>
        </div>
      ) : null}
      {error ? (
        <div className="terminal__overlay" role="status">
          <span className="terminal__notice-title">{t('Could not start the terminal')}</span>
          <span className="terminal__notice-text">{t(error)}</span>
          <button type="button" className="btn btn--sm" onClick={() => setRestartKey((v) => v + 1)}>
            {t('Restart the terminal')}
          </button>
        </div>
      ) : null}
      {exited !== null ? (
        <div className="terminal__overlay terminal__overlay--exited" role="status">
          <span className="terminal__notice-title">{t('The shell has exited')}</span>
          <span className="terminal__notice-text">
            {t('exit')} {exited}
          </span>
          <button type="button" className="btn btn--sm" onClick={() => setRestartKey((v) => v + 1)}>
            {t('Restart the terminal')}
          </button>
        </div>
      ) : null}
    </div>
  )
})

interface TerminalTab {
  key: string
  label: string
  /** Startup directory, fixed for the life of the tab. */
  cwd: string
  shell: string
}

/**
 * The integrated terminal, as a strip of terminal tabs.
 *
 * This is a real shell on a PTY, not a command runner over Pi's `bash` RPC:
 * every tab is its own process with a prompt, a working directory, interactive
 * programs and a scrollback. The renderer owns the screen (xterm.js); the main
 * process owns the processes (`TerminalManager`), so no Node access leaks into
 * the React tree.
 */
export function TerminalPanel({
  onClose,
  request,
  onRequestHandled,
  embedded = false
}: {
  onClose: () => void
  request?: TerminalRunRequest | null
  onRequestHandled: (seq: number) => void
  /** Draw as a column inside the side panel rather than a drawer. */
  embedded?: boolean
}) {
  const t = useT()
  const workspace = useAppStore((state) => state.workspace)
  const defaultShell = useAppStore((state) => state.settings.terminalShell ?? 'powershell')
  const storedHeight = useAppStore((state) => state.settings.terminalHeight)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const showToast = useAppStore((state) => state.showToast)

  const [height, setHeight] = useState(() =>
    typeof storedHeight === 'number' ? clampHeight(storedHeight) : defaultTerminalHeight()
  )
  const [tabs, setTabs] = useState<TerminalTab[]>(() => [
    { key: 'terminal-1', label: '', cwd: request?.cwd ?? workspace?.path ?? '', shell: defaultShell }
  ])
  const [activeKey, setActiveKey] = useState('terminal-1')
  const [assignedRequest, setAssignedRequest] = useState<{
    key: string
    request: TerminalRunRequest
  } | null>(null)
  const nextKeyRef = useRef(2)
  const assignedSequenceRef = useRef(0)
  const paneApis = useRef(new Map<string, TerminalPaneHandle>())
  const tabStripRef = useRef<HTMLDivElement | null>(null)
  const skipAutoFocusRef = useRef(false)
  const heightRef = useRef(height)
  const draggingRef = useRef(false)

  // The strip scrolls sideways and hides its scrollbar, so a tab opened past
  // its right edge used to be invisible while the pane below switched to it:
  // the reader saw the same strip and a different shell. The active tab follows
  // into view, exactly as the tool panel's own page strip does.
  useEffect(() => {
    tabStripRef.current
      ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeKey, tabs.length])

  useEffect(() => {
    heightRef.current = height
  }, [height])

  useEffect(() => {
    if (draggingRef.current) return
    const next =
      typeof storedHeight === 'number' ? clampHeight(storedHeight) : defaultTerminalHeight()
    heightRef.current = next
    setHeight(next)
  }, [storedHeight])

  useEffect(() => {
    const onWindowResize = () => {
      const next =
        typeof storedHeight === 'number'
          ? clampHeight(heightRef.current)
          : defaultTerminalHeight()
      heightRef.current = next
      setHeight(next)
    }
    window.addEventListener('resize', onWindowResize)
    return () => window.removeEventListener('resize', onWindowResize)
  }, [storedHeight])

  useEffect(() => () => document.body.classList.remove('terminal-resizing'), [])

  const setTabLabel = useCallback((key: string, label: string) => {
    setTabs((previous) =>
      previous.map((tab) => (tab.key === key && tab.label !== label ? { ...tab, label } : tab))
    )
  }, [])

  const openTab = useCallback((cwd: string) => {
    if (tabs.length >= MAX_TERMINAL_SESSIONS) return undefined
    const key = `terminal-${nextKeyRef.current}`
    nextKeyRef.current += 1
    setTabs((previous) => [...previous, { key, label: '', cwd, shell: defaultShell }])
    setActiveKey(key)
    return key
  }, [defaultShell, tabs.length])
  const addTab = () => openTab(workspace?.path ?? '')

  // Preserve existing shells on project changes, and never hand the command
  // to a tab opened for a different project.
  useEffect(() => {
    if (!request || request.seq === assignedSequenceRef.current) return
    assignedSequenceRef.current = request.seq
    const activeTab = tabs.find(tab => tab.key === activeKey)
    const key = activeTab?.cwd === request.cwd && paneApis.current.get(activeTab.key)?.canAcceptCommand() !== false
      ? activeTab.key
      : openTab(request.cwd)
    if (key) setAssignedRequest({ key, request })
    else {
      showToast(t('Terminal limit reached'), 'warning')
      onRequestHandled(request.seq)
    }
  }, [request, activeKey, tabs, openTab, onRequestHandled, showToast, t])

  const closeTab = useCallback(
    (key: string) => {
      const index = tabs.findIndex((tab) => tab.key === key)
      const next = tabs.filter((tab) => tab.key !== key)
      paneApis.current.delete(key)
      const closingActive = activeKey === key
      if (next.length === 0) {
        onClose()
        return
      }
      if (assignedRequest?.key === key) onRequestHandled(assignedRequest.request.seq)
      setTabs(next)
      if (closingActive) {
        setActiveKey(next[Math.max(0, index - 1)].key)
        return
      }
      // A background tab's close removes the button that held the keyboard, so
      // the tab that takes its place gets it back. When an embedded panel drops
      // back to a single terminal, the tab strip unmounts too — hand focus to
      // that remaining shell pane instead of dropping it on <body>.
      if (embedded && next.length === 1) {
        const remainingKey = next[0].key
        requestAnimationFrame(() => paneApis.current.get(remainingKey)?.focus())
        return
      }
      const focusIndex = tabIndexAfterClose(index, next.length)
      if (focusIndex < 0) return
      skipAutoFocusRef.current = true
      requestAnimationFrame(() => {
        const tabsInStrip = tabStripRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')
        const target = tabsInStrip?.[focusIndex] ?? null
        // A strip that no longer holds that tab must not leave the flag armed:
        // the next activation would silently refuse the keyboard.
        if (target) target.focus()
        else skipAutoFocusRef.current = false
      })
    },
    [tabs, activeKey, assignedRequest, embedded, onRequestHandled, onClose]
  )

  const activePane = useCallback(() => paneApis.current.get(activeKey), [activeKey])

  const copyOutput = useCallback(async () => {
    const text = activePane()?.copySelection() ?? ''
    if (!text.trim()) {
      showToast(t('There is nothing to copy yet'), 'warning')
      return
    }
    try {
      await navigator.clipboard.writeText(text)
      showToast(t('Copied to clipboard'))
    } catch {
      showToast(t('The clipboard is not available'), 'error')
    }
  }, [activePane, showToast, t])

  const clearOutput = useCallback(() => activePane()?.clear(), [activePane])
  const restart = useCallback(() => activePane()?.restart(), [activePane])

  const startResize = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      event.preventDefault()
      const handle = event.currentTarget
      const startY = event.clientY
      const startHeight = heightRef.current
      draggingRef.current = true
      document.body.classList.add('terminal-resizing')

      const move = (moveEvent: PointerEvent) => {
        const next = clampHeight(startHeight + (startY - moveEvent.clientY))
        heightRef.current = next
        setHeight(next)
      }
      const finish = () => {
        if (!draggingRef.current) return
        draggingRef.current = false
        handle.removeEventListener('pointermove', move)
        handle.removeEventListener('pointerup', finish)
        handle.removeEventListener('pointercancel', finish)
        handle.removeEventListener('lostpointercapture', finish)
        document.body.classList.remove('terminal-resizing')
        void updateSettings({ terminalHeight: heightRef.current })
      }

      handle.setPointerCapture(event.pointerId)
      handle.addEventListener('pointermove', move)
      handle.addEventListener('pointerup', finish)
      handle.addEventListener('pointercancel', finish)
      handle.addEventListener('lostpointercapture', finish)
    },
    [updateSettings]
  )

  const resizeFromKeyboard = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? RESIZE_STEP * 4 : RESIZE_STEP
      let delta: number
      if (event.key === 'ArrowUp') delta = step
      else if (event.key === 'ArrowDown') delta = -step
      else return
      event.preventDefault()
      const next = clampHeight(heightRef.current + delta)
      heightRef.current = next
      setHeight(next)
      void updateSettings({ terminalHeight: next })
    },
    [updateSettings]
  )

  const resetHeight = useCallback(() => {
    const next = defaultTerminalHeight()
    heightRef.current = next
    setHeight(next)
    void updateSettings({ terminalHeight: undefined })
  }, [updateSettings])

  // Inside the side panel the page tab already names the shell, so a single
  // terminal does not need a second tab strip above the screen. Its controls
  // float in the corner; the strip comes back as soon as there is a choice.
  const singleEmbedded = embedded && tabs.length === 1
  const tabDisplays = useMemo(
    () => formatTerminalTabDisplays(tabs, t('Terminal')),
    [tabs, t]
  )

  const actions = (
    <div className="terminal__actions">
      <button
        type="button"
        className="icon-btn"
        title={t('Copy the output')}
        aria-label={t('Copy the output')}
        onClick={() => void copyOutput()}
      >
        <Copy size={13} />
      </button>
      <button
        type="button"
        className="icon-btn"
        title={t('Clear')}
        aria-label={t('Clear')}
        onClick={clearOutput}
      >
        <Eraser size={13} />
      </button>
      <button
        type="button"
        className="icon-btn"
        title={t('Restart the terminal')}
        aria-label={t('Restart the terminal')}
        onClick={restart}
      >
        <RotateCcw size={13} />
      </button>
      {embedded ? null : (
        <button type="button" className="icon-btn" title={t('Close')} aria-label={t('Close')} onClick={onClose}>
          <X size={14} />
        </button>
      )}
    </div>
  )

  return (
    <section
      className="terminal"
      data-embedded={embedded || undefined}
      style={embedded ? undefined : { height: `${height}px` }}
      aria-label={t('Terminal')}
    >
      <div
        className="terminal__resizer"
        role="separator"
        aria-orientation="horizontal"
        aria-label={t('Resize the terminal')}
        aria-valuenow={height}
        aria-valuemin={MIN_TERMINAL_HEIGHT}
        aria-valuemax={Math.max(MIN_TERMINAL_HEIGHT, Math.round(window.innerHeight * MAX_TERMINAL_HEIGHT_RATIO))}
        title={t('Drag to resize · double-click to reset')}
        tabIndex={embedded ? -1 : 0}
        onPointerDown={embedded ? undefined : startResize}
        onKeyDown={embedded ? undefined : resizeFromKeyboard}
        onDoubleClick={embedded ? undefined : resetHeight}
        hidden={embedded || undefined}
      />

      {singleEmbedded ? (
        <div className="terminal__floating">
          <button
            type="button"
            className="icon-btn terminal__new"
            title={t('New terminal')}
            aria-label={t('New terminal')}
            onClick={addTab}
          >
            <Plus size={14} />
          </button>
          {actions}
        </div>
      ) : (
        <div className="terminal__bar">
          <div
            ref={tabStripRef}
            className="terminal__tabstrip"
            role="tablist"
            aria-label={t('Terminal')}
            onKeyDown={(event) => {
              // The tablist owns one Tab stop and the arrows: Left/Right wrap
              // through the tabs and Home/End go to the ends, activating the
              // tab they land on. The close button stays its own stop.
              if (event.altKey || event.ctrlKey || event.metaKey) return
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
              const target = event.target
              if (!(target instanceof HTMLElement) || target.getAttribute('role') !== 'tab') return
              const tabsDom = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')]
              const index = tabsDom.indexOf(target)
              if (index < 0) return
              event.preventDefault()
              const next =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? tabsDom.length - 1
                    : event.key === 'ArrowRight'
                      ? (index + 1) % tabsDom.length
                      : (index - 1 + tabsDom.length) % tabsDom.length
              const nextTab = tabs[next]
              skipAutoFocusRef.current = true
              if (nextTab) setActiveKey(nextTab.key)
              tabsDom[next]?.focus()
            }}
          >
            {tabs.map((tab) => {
              const display = tabDisplays.get(tab.key)
              const labelText = display?.text ?? (tab.label || t('Terminal'))
              const labelTitle = display?.title ?? (tab.cwd ? `${labelText} — ${tab.cwd}` : labelText)
              return (
              <div
                key={tab.key}
                className="terminal__tab"
                data-active={tab.key === activeKey || undefined}
                // A shell tab closes on a middle click, like the panel's pages.
                onAuxClick={(event) => {
                  if (event.button !== 1) return
                  event.preventDefault()
                  closeTab(tab.key)
                }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab.key === activeKey}
                  tabIndex={tab.key === activeKey ? 0 : -1}
                  className="terminal__tab-main"
                  title={labelTitle}
                  onPointerDown={() => {
                    skipAutoFocusRef.current = false
                  }}
                  onClick={() => setActiveKey(tab.key)}
                >
                  <SquareTerminal size={18} className="terminal__tab-icon" />
                  <span className="terminal__tab-label">{labelText}</span>
                </button>
                <button
                  type="button"
                  className="terminal__tab-close"
                  title={t('Close')}
                  aria-label={t('Close')}
                  onClick={() => closeTab(tab.key)}
                >
                  <X size={16} />
                </button>
              </div>
              )
            })}
            <button
              type="button"
              className="terminal__new"
              title={t(
                tabs.length >= MAX_TERMINAL_SESSIONS ? 'Terminal limit reached' : 'New terminal'
              )}
              aria-label={t('New terminal')}
              disabled={tabs.length >= MAX_TERMINAL_SESSIONS}
              onClick={addTab}
            >
              <Plus size={18} />
            </button>
          </div>
          {actions}
        </div>
      )}

      <div className="terminal__body">
        {tabs.map((tab) => (
          <div
            key={tab.key}
            className="terminal__pane"
            data-active={tab.key === activeKey || undefined}
          >
            <TerminalPane
              ref={(api) => {
                if (api) paneApis.current.set(tab.key, api)
                else paneApis.current.delete(tab.key)
              }}
              active={tab.key === activeKey}
              cwd={tab.cwd}
              shell={tab.shell}
              request={tab.key === assignedRequest?.key ? assignedRequest.request : null}
              onRequestHandled={onRequestHandled}
              onLabel={(label) => setTabLabel(tab.key, label)}
              skipAutoFocusRef={skipAutoFocusRef}
            />
          </div>
        ))}
      </div>
    </section>
  )
}
