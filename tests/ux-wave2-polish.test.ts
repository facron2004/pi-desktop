import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { contrastRatio, type RgbaColor } from '../src/renderer/src/lib/accent-ink'

const read = (rel: string): string => readFileSync(path.resolve(process.cwd(), rel), 'utf8')

function extractBlock(css: string, selector: string, fromIndex = 0): string {
  const firstIdx = css.indexOf(selector, fromIndex)
  assert.ok(firstIdx >= 0, `selector not found: ${selector}`)
  let idx = firstIdx
  while (idx > 0 && css[idx - 1] !== '\n') {
    const nextIdx = css.indexOf(selector, idx + 1)
    if (nextIdx < 0) {
      idx = firstIdx
      break
    }
    idx = nextIdx
  }
  const open = css.indexOf('{', idx)
  assert.ok(open >= 0, `opening brace not found for ${selector}`)
  let depth = 0
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1
    else if (css[i] === '}') {
      depth -= 1
      if (depth === 0) return css.slice(open + 1, i)
    }
  }
  throw new Error(`unterminated block for ${selector}`)
}

function readTokens(block: string): Map<string, string> {
  const map = new Map<string, string>()
  const stripped = block.replace(/\/\*[\s\S]*?\*\//g, '')
  for (const match of stripped.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    map.set(match[1], match[2].trim())
  }
  return map
}

function parseCssColor(value: string): RgbaColor {
  const trimmed = value.trim()
  if (trimmed.startsWith('#')) {
    assert.match(trimmed, /^#[0-9a-f]{6}$/i, `expected 6-digit hex color, got ${value}`)
    return {
      r: Number.parseInt(trimmed.slice(1, 3), 16),
      g: Number.parseInt(trimmed.slice(3, 5), 16),
      b: Number.parseInt(trimmed.slice(5, 7), 16),
      a: 1
    }
  }
  const match = /^rgba?\(([^)]+)\)$/i.exec(trimmed)
  assert.ok(match, `unsupported CSS color literal: ${value}`)
  const parts = match[1].split(',').map((part) => Number.parseFloat(part.trim()))
  assert.ok(parts.length >= 3 && parts.every((n) => Number.isFinite(n)), `invalid rgba parts: ${value}`)
  return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 }
}

function resolveTokenColor(tokens: Map<string, string>, name: string, seen = new Set<string>()): RgbaColor {
  assert.ok(!seen.has(name), `cyclic CSS token reference: ${name}`)
  const raw = tokens.get(name)
  assert.ok(raw, `missing CSS token: ${name}`)
  const ref = /^var\((--[a-z0-9-]+)\)$/i.exec(raw.trim())
  if (ref) {
    seen.add(name)
    return resolveTokenColor(tokens, ref[1], seen)
  }
  return parseCssColor(raw)
}

function mixSrgb(first: RgbaColor, weightFirst: number, second: RgbaColor): RgbaColor {
  const w1 = weightFirst
  const w2 = 1 - w1
  return {
    r: first.r * w1 + second.r * w2,
    g: first.g * w1 + second.g * w2,
    b: first.b * w1 + second.b * w2,
    a: 1
  }
}

function alphaOver(fg: RgbaColor, bg: RgbaColor): RgbaColor {
  const a = fg.a
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1
  }
}

test('useDialogFocus prioritizes modal layers over overlay tool panels', () => {
  const hook = read('src/renderer/src/hooks/useDialogFocus.ts')
  const priorityFn = extractBlock(hook, 'function modalLayerPriority(dialog: HTMLElement): number {')

  assert.match(priorityFn, /if \(dialog\.closest\('\.mermaid-layer, \.lightbox-layer'\)\) return 3/)
  assert.match(priorityFn, /if \(dialog\.closest\('\.modal-layer, \.search-dialog-layer'\)\) return 2/)
  assert.match(
    priorityFn,
    /if \(dialog\.classList\.contains\('tool-panel--overlay'\) \|\| dialog\.hasAttribute\('data-overlay'\)\) return 0/
  )
  assert.match(priorityFn, /return 1/)

  const topFn = extractBlock(hook, 'function topModalDialog(): HTMLElement | undefined {')
  assert.match(topFn, /querySelectorAll<HTMLElement>\('\[aria-modal="true"\]'\)\)\.filter\(isVisible\)/)
  assert.match(topFn, /const priority = modalLayerPriority\(dialog\)/)
  assert.match(topFn, /if \(priority >= topPriority\)/)

  assert.match(hook, /const focusInitial = \(\) => \{\s*if \(topModalDialog\(\) !== dialog\) return/)
  assert.match(hook, /if \(event\.isComposing \|\| event\.keyCode === 229 \|\| topModalDialog\(\) !== dialog\) return/)
  assert.match(hook, /const top = topModalDialog\(\)/)
})

test('SessionRail uses 24px marker height without a 96px cap and scrolls when overflowing', () => {
  const rail = read('src/renderer/src/components/SessionRail.tsx')
  const css = read('src/renderer/src/styles/session-rail.css')

  const markerHeightMatch = /const SESSION_RAIL_MARKER_HEIGHT = (\d+)/.exec(rail)
  assert.ok(markerHeightMatch, 'SESSION_RAIL_MARKER_HEIGHT constant missing')
  const markerHeight = Number.parseInt(markerHeightMatch[1], 10)
  assert.equal(markerHeight, 24)
  assert.equal(6 * markerHeight, 144, '6 turns must scale past the retired 96px cap')

  assert.match(rail, /const railHeight = turns\.length \* SESSION_RAIL_MARKER_HEIGHT/)
  assert.match(rail, /style=\{\{ height: `min\(\$\{railHeight\}px, 50%\)` \}\}/)
  assert.doesNotMatch(rail, /Math\.min\(96\b/, 'retired 96px rail height cap returned')
  assert.match(rail, /setOverflowing\(track\.scrollHeight > rail\.clientHeight \+ 1\)/)
  assert.match(rail, /data-overflowing=\{overflowing \|\| undefined\}/)
  assert.match(rail, /fixedPopup=\{overflowing\}/)
  assert.match(rail, /function scrollTrackToMarker\(/)
  assert.match(rail, /next\.focus\(\{ preventScroll: true \}\)/)

  assert.match(extractBlock(css, '.session-rail {'), /max-height:\s*50%;/)
  const overflowingTrack = extractBlock(css, ".session-rail[data-overflowing='true'] .session-rail__track {")
  assert.match(overflowingTrack, /justify-content:\s*flex-start;/)
  assert.match(overflowingTrack, /overflow-y:\s*auto;/)
  assert.match(overflowingTrack, /overflow-x:\s*hidden;/)
  assert.match(extractBlock(css, '.session-rail__marker:focus-visible {'), /outline-offset:\s*-2px;/)
})

test('MermaidDiagram clears the titlebar, places close after toolbar, and uses roving tabindex', () => {
  const tsx = read('src/renderer/src/components/MermaidDiagram.tsx')
  const css = read('src/renderer/src/styles/mermaid.css')

  const layerCss = extractBlock(css, '.mermaid-layer {')
  assert.match(layerCss, /padding:\s*calc\(var\(--titlebar-h\) \+ var\(--sp-5\)\) 32px 36px;/)
  assert.match(layerCss, /-webkit-app-region:\s*no-drag;/)

  const fullscreenCss = extractBlock(css, '.mermaid-diagram--fullscreen {')
  assert.match(fullscreenCss, /height:\s*min\(900px, calc\(100vh - var\(--titlebar-h\) - 60px\)\);/)
  assert.match(fullscreenCss, /border-radius:\s*var\(--r-md\);/)

  const narrowMedia = extractBlock(css, '@media (max-width: 560px) {')
  assert.match(narrowMedia, /calc\(var\(--titlebar-h\) \+ var\(--sp-3\)\)/)
  assert.match(narrowMedia, /calc\(100vh - var\(--titlebar-h\) - var\(--sp-6\)\)/)
  assert.match(extractBlock(css, '.mermaid-diagram__dialog-close {'), /-webkit-app-region:\s*no-drag;/)

  assert.match(
    tsx,
    /useDialogFocus\(fullscreenRef, closeFullscreen, \{ enabled: fullscreen, initialFocus: 'dialog' \}\)/
  )
  assert.match(tsx, /const \[focusedIndex, setFocusedIndex\] = useState\(0\)/)
  assert.match(tsx, /const disabledFlags = \[[\s\S]*?!canExport[\s\S]*?\]/)
  assert.match(tsx, /const tabStopIndex = !disabledFlags\[focusedIndex\]/)
  assert.match(tsx, /\['ArrowLeft', 'ArrowRight', 'Home', 'End'\]\.includes\(event\.key\)/)
  assert.match(tsx, /querySelectorAll<HTMLButtonElement>\('button:not\(:disabled\)'\)/)
  for (let idx = 0; idx <= 6; idx += 1) {
    assert.match(
      tsx,
      new RegExp(`tabIndex=\\{tabStopIndex === ${idx} \\? 0 : -1\\}[\\s\\S]{0,60}?onFocus=\\{\\(\\) => setFocusedIndex\\(${idx}\\)\\}`),
      `MermaidDiagram toolbar button ${idx} must participate in roving tabindex`
    )
  }

  const toolsIdx = tsx.indexOf('className="mermaid-diagram__tools"')
  const closeIdx = tsx.indexOf('className="mermaid-diagram__dialog-close"')
  assert.ok(toolsIdx >= 0 && closeIdx > toolsIdx, 'fullscreen close button must follow the toolbar in DOM order')
})

test('controls.css defines .btn--ghost with transparent rest and hover surface', () => {
  const controls = read('src/renderer/src/styles/base/controls.css')
  const ghost = extractBlock(controls, '.btn--ghost {')
  assert.match(ghost, /background:\s*transparent;/)
  assert.match(ghost, /border-color:\s*transparent;/)
  assert.match(ghost, /color:\s*var\(--text-secondary\);/)

  const ghostHover = extractBlock(controls, '.btn--ghost:hover:not(:disabled) {')
  assert.match(ghostHover, /background:\s*var\(--bg-hover\);/)
  assert.match(ghostHover, /border-color:\s*transparent;/)
  assert.match(ghostHover, /color:\s*var\(--text-primary\);/)
})

test('TerminalPanel reveals close on coarse pointers, shrinks narrow tabs, and guards menu/focus', () => {
  const tsx = read('src/renderer/src/components/TerminalPanel.tsx')
  const css = read('src/renderer/src/styles/terminal.css')

  const coarseMedia = extractBlock(css, '@media (hover: none), (pointer: coarse), (any-pointer: coarse) {')
  assert.match(
    extractBlock(coarseMedia, '.terminal__tab {'),
    /padding-right:\s*calc\(var\(--ctl-xs\) \+ var\(--sp-2\)\);/
  )
  const coarseClose = extractBlock(coarseMedia, '.terminal__tab-close {')
  assert.match(coarseClose, /opacity:\s*1;/)
  assert.match(coarseClose, /pointer-events:\s*auto;/)

  const narrowContainer = extractBlock(css, '@container terminal-panel (max-width: 440px) {')
  assert.match(extractBlock(narrowContainer, '.terminal__tab {'), /min-width:\s*80px;/)

  assert.match(extractBlock(css, '.terminal__tabstrip {'), /padding-block:\s*3px;/)
  assert.match(extractBlock(css, '.terminal__resizer:focus-visible {'), /outline:\s*2px solid var\(--focus-ring\);/)
  assert.match(extractBlock(css, '.terminal__resizer:focus-visible {'), /outline-offset:\s*-2px;/)
  assert.match(
    extractBlock(css, '.terminal__tabstrip .terminal__new:focus-visible {'),
    /outline-offset:\s*-2px;/
  )
  assert.match(extractBlock(css, '.terminal__tabstrip .terminal__new:disabled {'), /opacity:\s*0\.45;/)
  assert.match(
    extractBlock(css, '.terminal__floating + .terminal__body .terminal__xterm {'),
    /padding-top:\s*calc\(var\(--ctl-sm\) \+ var\(--sp-4\)\);/
  )

  assert.match(tsx, /document\.addEventListener\('focusin', onFocusIn, true\)/)
  assert.match(tsx, /if \(event\.key === 'Tab'\) \{\s*event\.preventDefault\(\)\s*closeMenu\(true\)\s*return\s*\}/)
  assert.match(tsx, /<div className="terminal__actions">[\s\S]*?title=\{t\('Close'\)\}/)
  assert.doesNotMatch(
    tsx.match(/<div className="terminal__actions">[\s\S]*?<\/div>/)?.[0] ?? '',
    /<button(?![^>]*type="button")/
  )
})

test('ReviewView auto-collapses files and falls back to unified diff when narrow', () => {
  const tsx = read('src/renderer/src/components/ReviewView.tsx')
  const css = read('src/renderer/src/styles/review.css')

  assert.match(tsx, /const \[narrowPanel, setNarrowPanel\] = useState\(false\)/)
  assert.match(tsx, /const narrowAutoClosedRef = useRef\(false\)/)
  assert.match(tsx, /const narrow = node\.clientWidth > 0 && node\.clientWidth <= 480/)
  assert.match(
    tsx,
    /if \(narrow\) \{\s*setFilesOpen\(\(open\) => \{\s*if \(open\) narrowAutoClosedRef\.current = true\s*return false\s*\}\)\s*\} else if \(narrowAutoClosedRef\.current\) \{\s*narrowAutoClosedRef\.current = false\s*setFilesOpen\(true\)\s*\}/
  )
  assert.equal((tsx.match(/narrowAutoClosedRef\.current = false/g) ?? []).length, 3)
  assert.match(tsx, /split=\{diffSplit && !narrowPanel\}/)
  assert.match(
    tsx,
    /className="btn btn--ghost"\s+disabled=\{refreshing\}\s+aria-busy=\{refreshing \|\| undefined\}[\s\S]{0,80}?t\(refreshing \? 'Retrying…' : 'Try again'\)/
  )

  const narrowReview = extractBlock(css, '@container inspector-content (max-width: 360px) {')
  assert.match(extractBlock(narrowReview, '.review__bar {'), /gap:\s*var\(--sp-1\) var\(--sp-2\);/)
  assert.match(extractBlock(narrowReview, '.review__bar {'), /padding:\s*var\(--sp-1\) var\(--sp-3\);/)
})

test('MarketplaceSetupDialog guards close/controls while busy and translates errors', () => {
  const tsx = read('src/renderer/src/components/MarketplaceSetupDialog.tsx')

  assert.match(tsx, /const requestClose = \(\) => \{\s*if \(!busy\) onClose\(\)\s*\}/)
  assert.match(tsx, /useDialogFocus\(dialogRef, requestClose\)/)
  assert.match(tsx, /className="modal-layer" onMouseDown=\{requestClose\}/)
  assert.match(tsx, /className="icon-btn modal__close" aria-label=\{t\('Close'\)\} disabled=\{busy\} onClick=\{requestClose\}/)
  assert.match(tsx, /className="btn btn--sm marketplace-setup__hint-link"\s+disabled=\{busy\}/)
  assert.match(tsx, /type="password"[\s\S]{0,160}?disabled=\{busy\}/)
  assert.match(tsx, /if \(event\.key !== 'Enter' \|\| busy \|\| !apiKey\.trim\(\)\) return/)
  assert.match(tsx, /const run = async \(\): Promise<void> => \{\s*if \(busy\) return/)
  assert.match(tsx, /<button type="button" className="btn" disabled=\{busy\} onClick=\{requestClose\}>/)
  assert.match(
    tsx,
    /disabled=\{checking \|\| busy \|\| \(setup\.kind === 'api-key' && !apiKey\.trim\(\)\)\}\s+aria-busy=\{busy \|\| undefined\}/
  )
  assert.match(tsx, /<p className="marketplace-setup__error" role="alert">\s*\{t\(error\)\}\s*<\/p>/)
})

test('DateTimeField implements roving grid and wheel navigation, disabled guard, and 24px Now button', () => {
  const tsx = read('src/renderer/src/components/DateTimeField.tsx')
  const css = read('src/renderer/src/styles/scheduled-tasks.css')

  assert.match(tsx, /disabled = false/)
  assert.match(tsx, /disabled=\{disabled\}\s+onClick=\{\(\) => \{\s*if \(!disabled\) toggle\(\)\s*\}\}/)
  assert.match(tsx, /role="grid"/)
  assert.match(tsx, /role="row" className="datetime-field__week-row"/)
  assert.match(tsx, /role="gridcell"/)
  assert.match(tsx, /tabIndex=\{key === tabbableDayKey \? 0 : -1\}/)
  for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']) {
    assert.match(tsx, new RegExp(`event\\.key === '${key}'`), `DateTimeField calendar missing ${key} navigation`)
  }
  assert.match(tsx, /pendingDayFocusRef\.current = nextKey/)
  assert.match(tsx, /useLayoutEffect\(\(\) => \{\s*const pending = pendingDayFocusRef\.current/)
  assert.match(tsx, /setWheelScrollSeq\(\(seq\) => seq \+ 1\)/)

  assert.match(tsx, /role="listbox"/)
  assert.match(tsx, /role="option"/)
  assert.match(tsx, /const \[roving, setRoving\] = useState<number \| null>\(null\)/)
  assert.match(tsx, /tabIndex=\{value === tabbable \? 0 : -1\}/)
  for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageUp', 'PageDown']) {
    assert.match(tsx, new RegExp(`if \\(event\\.key === '${key}'\\) next =`), `TimeWheel missing ${key} navigation`)
  }

  assert.match(extractBlock(css, '.datetime-field__now {'), /min-height:\s*var\(--ctl-xs\);/)
  assert.match(
    extractBlock(css, '.popover.datetime-field__popover {'),
    /max-width:\s*min\(420px, calc\(100vw - 24px\)\);/
  )
  assert.match(
    extractBlock(css, ".popover.datetime-field__popover:has(.datetime-field[data-mode='datetime']) {"),
    /width:\s*min\(400px, calc\(100vw - 24px\)\);/
  )
})

test('AppearanceSettings exposes 4 listbox triggers with keyboard open and restores focus on font clear', () => {
  const tsx = read('src/renderer/src/components/settings/AppearanceSettings.tsx')

  assert.match(tsx, /import \{ handleListboxTriggerKeyDown, Popover \} from '\.\.\/Popover'/)
  assert.equal((tsx.match(/aria-haspopup="listbox"/g) ?? []).length, 4)
  assert.equal((tsx.match(/handleListboxTriggerKeyDown\(event, open, toggle\)/g) ?? []).length, 4)

  assert.match(tsx, /const fontSearchRef = useRef<HTMLInputElement>\(null\)/)
  assert.match(tsx, /<input\s+ref=\{fontSearchRef\}/)
  assert.match(
    tsx,
    /className="font-menu__clear"[\s\S]{0,160}?onClick=\{\(\) => \{\s*setFontQuery\(''\)\s*fontSearchRef\.current\?\.focus\(\)\s*\}\}/
  )
})

test('Wave 2 dark and light contrast formulas meet >= 4.5:1 WCAG AA and lock focus/contrast rules', () => {
  const tokensCss = read('src/renderer/src/styles/tokens.css')
  const darkTokens = readTokens(extractBlock(tokensCss, ':root {'))
  const lightTokens = new Map(darkTokens)
  for (const [key, value] of readTokens(extractBlock(tokensCss, ":root[data-theme='light'] {"))) {
    lightTokens.set(key, value)
  }

  for (const [theme, tokens] of [
    ['dark', darkTokens],
    ['light', lightTokens]
  ] as const) {
    const c = (name: string) => resolveTokenColor(tokens, name)
    const canvas = c('--surface-canvas')
    const overlay = c('--surface-overlay')
    const sunken = c('--surface-sunken')
    const hover = c('--bg-hover')
    const active = c('--bg-active')
    const primary = c('--text-primary')
    const pure = c('--text-pure')
    const secondary = c('--text-secondary')
    const accentText = c('--accent-text')
    const accentSoft = c('--accent-soft')
    const blue = c('--blue')
    const blueSoft = c('--blue-soft')
    const red = c('--red')
    const redSoft = c('--red-soft')
    const violet = c('--violet')
    const violetSoft = c('--violet-soft')
    const lane0 = c('--graph-lane-0')

    for (const [label, bg] of [
      ['canvas', canvas],
      ['overlay', overlay],
      ['sunken', sunken],
      ['bg-hover', hover],
      ['bg-active', active]
    ] as const) {
      const ratio = contrastRatio(secondary, bg)
      assert.ok(ratio >= 4.5, `${theme} --text-secondary on ${label} (${ratio.toFixed(2)}:1) fell below 4.5:1`)
    }

    const accentBadgeFg = mixSrgb(pure, 0.35, accentText)
    for (const [label, surface] of [
      ['canvas', canvas],
      ['overlay', overlay]
    ] as const) {
      const bg = alphaOver(accentSoft, surface)
      const ratio = contrastRatio(accentBadgeFg, bg)
      assert.ok(ratio >= 4.5, `${theme} accent badge on ${label} (${ratio.toFixed(2)}:1) fell below 4.5:1`)
    }

    const headRefRatio = contrastRatio(mixSrgb(pure, 0.3, lane0), hover)
    assert.ok(headRefRatio >= 4.5, `${theme} head ref chip on bg-hover (${headRefRatio.toFixed(2)}:1) fell below 4.5:1`)

    const mcpTransportRatio = contrastRatio(mixSrgb(primary, 0.3, blue), alphaOver(blueSoft, overlay))
    assert.ok(
      mcpTransportRatio >= 4.5,
      `${theme} MCP transport badge on overlay (${mcpTransportRatio.toFixed(2)}:1) fell below 4.5:1`
    )

    const mcpDisabledRatio = contrastRatio(mixSrgb(primary, 0.15, red), alphaOver(redSoft, sunken))
    assert.ok(
      mcpDisabledRatio >= 4.5,
      `${theme} MCP disabled badge on sunken (${mcpDisabledRatio.toFixed(2)}:1) fell below 4.5:1`
    )

    const mcpOverrideRatio = contrastRatio(mixSrgb(primary, 0.15, violet), alphaOver(violetSoft, overlay))
    assert.ok(
      mcpOverrideRatio >= 4.5,
      `${theme} MCP override/trust on overlay (${mcpOverrideRatio.toFixed(2)}:1) fell below 4.5:1`
    )
  }

  const commitCss = read('src/renderer/src/styles/commit-history.css')
  assert.match(extractBlock(commitCss, '.change-graph__head {'), /color:\s*var\(--text-secondary\);/)
  assert.match(
    extractBlock(commitCss, ".change-graph__ref[data-kind='head'] {"),
    /color:\s*color-mix\(in srgb, var\(--text-pure\) 30%, var\(--graph-lane-0\)\);/
  )
  assert.match(extractBlock(commitCss, ".change-graph__ref[data-kind='remote'] {"), /color:\s*var\(--text-secondary\);/)

  const sessionTreeCss = read('src/renderer/src/styles/session-tree.css')
  assert.match(
    extractBlock(sessionTreeCss, '.session-tree__current {'),
    /color:\s*color-mix\(in srgb, var\(--text-pure\) 35%, var\(--accent-text\)\);/
  )

  const marketplaceCss = read('src/renderer/src/styles/marketplace.css')
  assert.match(
    extractBlock(marketplaceCss, ".marketplace-tabs button[data-active='true'] .marketplace-tab__count {"),
    /color:\s*color-mix\(in srgb, var\(--text-pure\) 35%, var\(--accent-text\)\);/
  )

  const mcpCss = read('src/renderer/src/styles/mcp.css')
  assert.match(
    extractBlock(mcpCss, '.mcp__trust {'),
    /color:\s*color-mix\(in srgb, var\(--text-primary\) 15%, var\(--violet\)\);/
  )
  assert.match(
    extractBlock(mcpCss, ".mcp__badge[data-kind='transport'] {"),
    /color:\s*color-mix\(in srgb, var\(--text-primary\) 30%, var\(--blue\)\);/
  )
  assert.match(
    extractBlock(mcpCss, ".mcp__badge[data-kind='disabled'] {"),
    /color:\s*color-mix\(in srgb, var\(--text-primary\) 15%, var\(--red\)\);/
  )
  assert.match(
    extractBlock(mcpCss, ".mcp__badge[data-kind='override'] {"),
    /color:\s*color-mix\(in srgb, var\(--text-primary\) 15%, var\(--violet\)\);/
  )

  const trayCss = read('src/renderer/src/styles/tray-popup.css')
  assert.match(extractBlock(trayCss, '.tray__section {'), /color:\s*var\(--text-secondary\);/)
  assert.match(extractBlock(trayCss, '.tray__empty {'), /color:\s*var\(--text-secondary\);/)

  const globalCss = read('src/renderer/src/styles/global.css')
  assert.match(extractBlock(globalCss, '.diff__gap {'), /color:\s*var\(--text-secondary\);/)
  assert.match(extractBlock(globalCss, '.modal__answer:focus-within {'), /outline:\s*2px solid var\(--focus-ring\);/)
  assert.match(extractBlock(globalCss, '.tool-panel__tab-scroll {'), /padding-inline:\s*var\(--sp-1\);/)
  assert.match(extractBlock(globalCss, '.tool-panel__new-tab:focus-visible {'), /outline-offset:\s*-2px;/)
})

test('Wave 2 stylesheets stay free of deprecated --text-2xs', () => {
  const wave2Styles = [
    'src/renderer/src/styles/appearance.css',
    'src/renderer/src/styles/commit-history.css',
    'src/renderer/src/styles/goal.css',
    'src/renderer/src/styles/marketplace.css',
    'src/renderer/src/styles/mcp.css',
    'src/renderer/src/styles/scheduled-tasks.css',
    'src/renderer/src/styles/session-tree.css',
    'src/renderer/src/styles/side-chat.css',
    'src/renderer/src/styles/subagent-conversation.css',
    'src/renderer/src/styles/subagent-stage.css',
    'src/renderer/src/styles/swarm-panel.css',
    'src/renderer/src/styles/tray-popup.css',
    'src/renderer/src/styles/browser-and-images.css',
    'src/renderer/src/styles/diff-actions.css',
    'src/renderer/src/styles/file-viewer.css',
    'src/renderer/src/styles/lightbox.css',
    'src/renderer/src/styles/mermaid.css',
    'src/renderer/src/styles/review.css',
    'src/renderer/src/styles/session-rail.css',
    'src/renderer/src/styles/terminal.css'
  ]
  for (const rel of wave2Styles) {
    assert.doesNotMatch(read(rel), /--text-2xs\b/, `${rel} reintroduced deprecated --text-2xs`)
  }
})
