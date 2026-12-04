import type { ITheme } from '@xterm/xterm'
import { basename } from './path'

/**
 * Full 16-color ANSI palettes calibrated for WCAG AA (>= 4.5:1) against
 * Default Dark (`#0d0f13`) and Default Light (`#f2f2f2`) terminal canvases.
 *
 * Leaving xterm's built-in dark ANSI palette untouched left 11/16 colors
 * failing AA in Light mode and 5/16 (including dim/brightBlack hints) failing
 * in Dark mode.
 */
export const DARK_ANSI_PALETTE = {
  black: '#8a92a3',
  red: '#ff7b72',
  green: '#56d364',
  yellow: '#e3b341',
  blue: '#79c0ff',
  magenta: '#d2a8ff',
  cyan: '#56d4dd',
  white: '#d9e0ee',
  brightBlack: '#9ca4b4',
  brightRed: '#ffa198',
  brightGreen: '#7ee787',
  brightYellow: '#f2cc60',
  brightBlue: '#a5d6ff',
  brightMagenta: '#e2c5ff',
  brightCyan: '#7ce3eb',
  brightWhite: '#f5f7fb'
} as const

export const LIGHT_ANSI_PALETTE = {
  black: '#1f2328',
  red: '#b62324',
  green: '#116329',
  yellow: '#805200',
  blue: '#0958b8',
  magenta: '#8234b6',
  cyan: '#0d6870',
  white: '#57606a',
  brightBlack: '#57606a',
  brightRed: '#a40e26',
  brightGreen: '#146d30',
  brightYellow: '#754b00',
  brightBlue: '#0550ae',
  brightMagenta: '#6639ba',
  brightCyan: '#0a5e66',
  brightWhite: '#3c434a'
} as const

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)))
}

function clampAlpha(value: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(value) ? value : 1))
}

function parseAlpha(raw: string | undefined): number {
  if (!raw) return 1
  const trimmed = raw.trim()
  if (trimmed.endsWith('%')) {
    return clampAlpha(parseFloat(trimmed.slice(0, -1)) / 100)
  }
  return clampAlpha(parseFloat(trimmed))
}

/**
 * Convert a CSS color string (hex, legacy `rgb()/rgba()`, CSS Color 4
 * space-separated `rgb(r g b / a)`, or Chromium `color(srgb r g b / a)`
 * returned from `color-mix()`) into an xterm.js-compatible `#hex` or
 * `rgb(...)` / `rgba(...)` string.
 */
export function normalizeXtermColor(
  raw: string,
  fallback: string,
  allowAlpha = false
): string {
  const value = raw.trim()
  if (!value) return fallback

  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)) {
    return value
  }
  if (/^#[0-9a-f]{8}$/i.test(value)) {
    if (allowAlpha) return value
    const alpha = parseInt(value.slice(7, 9), 16)
    return alpha === 255 ? value.slice(0, 7) : fallback
  }

  // Legacy comma syntax: rgb(r, g, b) / rgba(r, g, b, a)
  const commaRgb = value.match(
    /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.%]+))?\s*\)$/i
  )
  if (commaRgb) {
    const r = clampByte(parseFloat(commaRgb[1]))
    const g = clampByte(parseFloat(commaRgb[2]))
    const b = clampByte(parseFloat(commaRgb[3]))
    const a = parseAlpha(commaRgb[4])
    if (a < 1) {
      if (!allowAlpha) return fallback
      return `rgba(${r}, ${g}, ${b}, ${Number(a.toFixed(3))})`
    }
    return `rgb(${r}, ${g}, ${b})`
  }

  // CSS Color 4 space syntax: rgb(r g b / a)
  const spaceRgb = value.match(
    /^rgba?\(\s*([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)(?:\s*\/\s*([0-9.%]+))?\s*\)$/i
  )
  if (spaceRgb) {
    const r = clampByte(parseFloat(spaceRgb[1]))
    const g = clampByte(parseFloat(spaceRgb[2]))
    const b = clampByte(parseFloat(spaceRgb[3]))
    const a = parseAlpha(spaceRgb[4])
    if (a < 1) {
      if (!allowAlpha) return fallback
      return `rgba(${r}, ${g}, ${b}, ${Number(a.toFixed(3))})`
    }
    return `rgb(${r}, ${g}, ${b})`
  }

  // Chromium computed color-mix(in srgb, ...): color(srgb r g b / a)
  const srgb = value.match(
    /^color\(\s*srgb\s+([0-9.eE+-]+)\s+([0-9.eE+-]+)\s+([0-9.eE+-]+)(?:\s*\/\s*([0-9.%eE+-]+))?\s*\)$/i
  )
  if (srgb) {
    const r = clampByte(parseFloat(srgb[1]) * 255)
    const g = clampByte(parseFloat(srgb[2]) * 255)
    const b = clampByte(parseFloat(srgb[3]) * 255)
    const a = parseAlpha(srgb[4])
    if (a < 1) {
      if (!allowAlpha) return fallback
      return `rgba(${r}, ${g}, ${b}, ${Number(a.toFixed(3))})`
    }
    return `rgb(${r}, ${g}, ${b})`
  }

  return fallback
}

/**
 * Resolve a CSS custom property to an xterm-safe concrete color via a transient
 * computed-color probe so `color-mix()` and nested `var()` expressions resolve
 * through Chromium's style engine instead of falling back to `#000000`.
 */
export function resolveComputedCssColor(
  tokenName: string,
  fallback: string,
  allowAlpha = false
): string {
  if (typeof window === 'undefined' || typeof document === 'undefined') return fallback
  const root = document.documentElement
  if (!root) return fallback

  const probe = document.createElement('span')
  probe.setAttribute('aria-hidden', 'true')
  probe.style.position = 'fixed'
  probe.style.visibility = 'hidden'
  probe.style.pointerEvents = 'none'
  probe.style.color = `var(${tokenName})`
  root.appendChild(probe)
  try {
    const computed = window.getComputedStyle(probe).color
    return normalizeXtermColor(computed, fallback, allowAlpha)
  } finally {
    probe.remove()
  }
}

export function terminalMinimumContrastRatio(isContrast: boolean): number {
  return isContrast ? 7 : 4.5
}

export interface TerminalThemeResolver {
  (tokenName: string, fallback: string, allowAlpha?: boolean): string
}

/** Build the complete xterm.js theme with concrete resolved tokens and 16-color AA ANSI palette. */
export function buildTerminalTheme(
  isDark: boolean,
  resolveColor: TerminalThemeResolver = resolveComputedCssColor
): ITheme {
  const defaultBg = isDark ? '#0d0f13' : '#f2f2f2'
  const defaultFg = isDark ? '#f2f4f8' : '#242424'
  const defaultCursor = isDark ? '#4c9aff' : '#292929'
  const defaultSelection = isDark ? 'rgba(76, 154, 255, 0.32)' : 'rgba(41, 41, 41, 0.35)'

  const background = resolveColor('--surface-sunken', defaultBg, false)
  const foreground = resolveColor('--text-primary', defaultFg, false)
  const cursor = resolveColor('--accent', defaultCursor, false)
  const selectionBackground = resolveColor('--selection-bg', defaultSelection, true)
  const ansi = isDark ? DARK_ANSI_PALETTE : LIGHT_ANSI_PALETTE

  return {
    background,
    foreground,
    cursor,
    cursorAccent: background,
    selectionBackground,
    ...ansi
  }
}

export interface TerminalUrlMatch {
  url: string
  start: number
  end: number
}

const URL_PATTERN = /https?:\/\/[^\s<>"'`\u0000-\u001f]+/g

/**
 * Find clickable HTTP(S) URLs on one terminal line, stripping balanced or
 * trailing sentence punctuation so `(https://example.com/a).` opens cleanly.
 */
export function findTerminalUrlMatches(lineText: string): TerminalUrlMatch[] {
  const matches: TerminalUrlMatch[] = []
  URL_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = URL_PATTERN.exec(lineText)) !== null) {
    let raw = match[0]
    while (raw.length > 0) {
      const last = raw[raw.length - 1]
      if (/[.,;:!?]/.test(last)) {
        raw = raw.slice(0, -1)
        continue
      }
      if (last === ')' && (raw.match(/\(/g)?.length ?? 0) < (raw.match(/\)/g)?.length ?? 0)) {
        raw = raw.slice(0, -1)
        continue
      }
      if (last === ']' && (raw.match(/\[/g)?.length ?? 0) < (raw.match(/\]/g)?.length ?? 0)) {
        raw = raw.slice(0, -1)
        continue
      }
      if (last === '}' && (raw.match(/\{/g)?.length ?? 0) < (raw.match(/\}/g)?.length ?? 0)) {
        raw = raw.slice(0, -1)
        continue
      }
      break
    }
    try {
      const parsed = new URL(raw)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
      matches.push({
        url: raw,
        start: match.index,
        end: match.index + raw.length
      })
    } catch {
      /* ignore malformed URL fragment */
    }
  }
  return matches
}

export interface TerminalTabLabelInput {
  key: string
  label: string
  cwd: string
}

export interface TerminalTabDisplay {
  text: string
  title: string
}

/**
 * Build disambiguated tab labels and `cwd`-bearing tooltips so multiple shells
 * across projects are distinguishable at a glance.
 */
export function formatTerminalTabDisplays(
  tabs: readonly TerminalTabLabelInput[],
  fallbackLabel: string
): Map<string, TerminalTabDisplay> {
  const baseCounts = new Map<string, number>()
  for (const tab of tabs) {
    const base = tab.label || fallbackLabel
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1)
  }

  const candidateCounts = new Map<string, number>()
  const candidates = tabs.map((tab) => {
    const base = tab.label || fallbackLabel
    const duplicate = (baseCounts.get(base) ?? 0) > 1
    const folder = tab.cwd ? basename(tab.cwd) : ''
    const text = duplicate && folder ? `${base} · ${folder}` : base
    candidateCounts.set(text, (candidateCounts.get(text) ?? 0) + 1)
    return { tab, text }
  })

  const seen = new Map<string, number>()
  const result = new Map<string, TerminalTabDisplay>()
  for (const { tab, text } of candidates) {
    const total = candidateCounts.get(text) ?? 1
    let display = text
    if (total > 1) {
      const ordinal = (seen.get(text) ?? 0) + 1
      seen.set(text, ordinal)
      display = `${text} (${ordinal})`
    }
    const title = tab.cwd ? `${display} — ${tab.cwd}` : display
    result.set(tab.key, { text: display, title })
  }
  return result
}
