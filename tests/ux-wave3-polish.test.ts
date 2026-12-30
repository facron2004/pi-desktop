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

function parsePx(value: string): number {
  const match = /^(-?\d+(?:\.\d+)?)px$/i.exec(value.trim())
  assert.ok(match, `expected px value, got ${value}`)
  return Number.parseFloat(match[1])
}

const REMOTE_ERROR_KEYS = [
  'Choose a port between 1024 and 65535, or 0 for automatic.',
  'Enter a full address, for example https://pi.example.com.',
  'A public address must start with https://.',
  'A public address must use https://; http:// is only allowed on your own network.',
  'A public address cannot carry a username or password.',
  'Enter only the address, with no path, query or fragment.',
  'Start remote access before creating a pairing code.',
  'Saved remote access settings could not be read.',
  'Saved remote access settings are not a file.',
  'Saved remote access settings exceed the size limit.',
  'Remote access settings could not be saved. Remote access was stopped.',
  'Remote access is stopped for this session, but saved settings may restore access after restart.',
  'The remote access listener did not return a TCP port.',
  'Remote access is not listening on a local port.'
] as const

test('RemoteAccessSettings preserves dirty/invalid drafts, exposes inline errors, and keeps unique copy labels', () => {
  const tsx = read('src/renderer/src/components/RemoteAccessSettings.tsx')
  const css = read('src/renderer/src/styles/remote-access-settings.css')
  const i18n = read('src/renderer/src/lib/i18n.ts')

  assert.match(tsx, /const \[portDirty, setPortDirty\] = useState\(false\)/)
  assert.match(tsx, /const \[publicDirty, setPublicDirty\] = useState\(false\)/)
  assert.match(tsx, /const \[portError, setPortError\] = useState\(''\)/)
  assert.match(tsx, /const \[publicError, setPublicError\] = useState\(''\)/)
  assert.match(tsx, /const portErrorId = useId\(\)/)
  assert.match(tsx, /const publicErrorId = useId\(\)/)

  assert.match(tsx, /if \(!portDirty && !portError && document\.activeElement !== portRef\.current\)/)
  assert.match(tsx, /if \(!publicDirty && !publicError && document\.activeElement !== publicRef\.current\)/)
  assert.match(tsx, /\}, \[status, portDirty, portError, publicDirty, publicError\]\)/)

  assert.match(
    tsx,
    /if \(kind === 'port'\) \{\s*setPortError\(message\)\s*setPortDirty\(true\)\s*\} else if \(kind === 'publicUrl'\) \{\s*setPublicError\(message\)\s*setPublicDirty\(true\)/
  )
  assert.match(
    tsx,
    /setPortError\('Enter a port between 1024 and 65535, or leave it empty for automatic\.'\)\s*setPortDirty\(true\)\s*setNetworkError\(''\)/
  )

  assert.match(tsx, /<p id=\{publicErrorId\} className="remote-access-field-error" role="alert">[\s\S]*?\{t\(publicError\)\}/)
  assert.match(tsx, /<p id=\{portErrorId\} className="remote-access-field-error" role="alert">[\s\S]*?\{t\(portError\)\}/)
  assert.match(tsx, /aria-invalid=\{publicError \? true : undefined\}\s+aria-describedby=\{publicError \? publicErrorId : undefined\}/)
  assert.match(tsx, /aria-invalid=\{portError \? true : undefined\}\s+aria-describedby=\{portError \? portErrorId : undefined\}/)
  assert.match(tsx, /setPublicDirty\(value\.trim\(\) !== \(status\.publicUrl \?\? ''\)\)/)
  assert.match(tsx, /setPortDirty\(value\.trim\(\) !== saved\)/)

  assert.match(tsx, /aria-label=\{`\$\{t\('Copy address'\)\}: \$\{address\.url\}`\}/)
  assert.match(tsx, /aria-label=\{selectedAddress \? `\$\{t\('Copy address'\)\}: \$\{selectedAddress\.url\}` : t\('Copy address'\)\}/)
  assert.match(tsx, /label=\{tunnelBusy \? `\$\{t\('Public tunnel \(Cloudflare\)'\)\} · \$\{t\('Updating…'\)\}` : t\('Public tunnel \(Cloudflare\)'\)\}/)
  assert.match(tsx, /<div className="remote-access-error" role="alert">[\s\S]*?\{t\(networkError\)\}/)
  assert.match(tsx, /<div className="remote-access-error" role="alert">[\s\S]*?\{t\(displayError\)\}/)

  assert.doesNotMatch(css, /border-radius:\s*999px\b/)
  assert.ok((css.match(/border-radius:\s*var\(--r-full\);/g) ?? []).length >= 2)
  assert.match(extractBlock(css, '.remote-access-input--port {'), /width:\s*min\(176px,\s*46%\);/)
  assert.match(extractBlock(css, ".remote-access-input[aria-invalid='true'] {"), /border-color:\s*var\(--status-danger\);/)
  assert.match(extractBlock(css, '.remote-access-field-error {'), /color:\s*var\(--status-danger\);/)

  const zhCN = extractBlock(i18n, 'const zhCN: Record<string, string> = {')
  assert.equal(REMOTE_ERROR_KEYS.length, 14)
  for (const key of REMOTE_ERROR_KEYS) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const match = new RegExp(`'${escaped}':\\s*'([^']+)'`).exec(zhCN)
    assert.ok(match, `missing zhCN remote error key: ${key}`)
    assert.match(match[1], /[\u4e00-\u9fff]/, `expected Chinese translation for: ${key}`)
  }
})

test('the conversation submenu is a flyout card with a safe-triangle bridge and its own keyboard', () => {
  const menu = read('src/renderer/src/components/ConversationMenu.tsx')
  const subStart = menu.indexOf('function MenuSub({')
  assert.ok(subStart >= 0, 'MenuSub function not found in the shared conversation menu')
  const submenu = menu.slice(subStart)

  assert.match(submenu, /createPortal\(/)
  assert.match(submenu, /className="popover menu-sub__panel"/)
  assert.match(submenu, /role="menu"/)
  assert.match(submenu, /data-popover-parent=\{parentId\}/)
  // The bridge is the triangle the pointer crosses between the row and the card.
  assert.match(submenu, /className="menu-sub__bridge"/)
  assert.match(submenu, /clipPath: `polygon\(/)
  // The flyout keeps a gap from the menu card's own edge. The row's right edge
  // sits inside that card's padding, so measuring the row put the cards flush.
  assert.match(submenu, /trigger\.closest\('\.popover'\)\?\.getBoundingClientRect\(\) \?\? rect/)
  assert.match(submenu, /const gap = 6/)
  assert.match(submenu, /let left = card\.right \+ gap/)
  assert.match(submenu, /left = card\.left - width - gap/)
  // ArrowRight opens and focuses; ArrowLeft/Escape close back onto the row.
  assert.match(submenu, /event\.key === 'ArrowRight'[\s\S]{0,200}?openNow\(\)[\s\S]{0,80}?focusFirst\(\)/)
  assert.match(submenu, /ArrowLeft' \|\| event\.key === 'Escape'[\s\S]{0,160}?closeSubmenu\(true\)/)
  // The flyout panel's own handler is what keeps Escape closing only the card.
  const flyout = submenu.slice(submenu.indexOf('className="popover menu-sub__panel"'))
  assert.match(
    flyout,
    /onKeyDown=\{\(event\) => \{[\s\S]{0,420}?event\.key === 'ArrowLeft' \|\| event\.key === 'Escape'[\s\S]{0,160}?closeSubmenu\(true\)/
  )

  assert.match(menu, /const branchDisabled = running \|\| stopping/)
  assert.match(menu, /\(event\.key === 'r' \|\| event\.key === 'R'\) && canRename/)
  assert.match(menu, /disabled=\{branchDisabled\}/)
  assert.match(menu, /event\.target\.closest\('\.menu-sub__panel'\)\) return/)

  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  assert.match(sidebar, /const branchDisabled = running \|\| stopping/)
  assert.match(
    sidebar,
    /const branchDisabledReason = branchDisabled\s*\?\s*t\('Wait for the current turn to finish before branching'\)\s*:\s*undefined/
  )
  assert.match(sidebar, /onFork=\{\(\) => onForkSession\(session\)\}/)
  assert.match(sidebar, /onDuplicate=\{\(\) => onDuplicateSession\(session\)\}/)
})

test('Wave 3 layout polish keeps 24px links, button-scoped hover, badge wrap, and folded folder shrink', () => {
  const tokensCss = read('src/renderer/src/styles/tokens.css')
  const darkTokens = readTokens(extractBlock(tokensCss, ':root {'))
  const ctlXs = parsePx(darkTokens.get('--ctl-xs') ?? '')
  assert.ok(ctlXs >= 24, `--ctl-xs (${ctlXs}px) fell below 24px`)

  const commandsLink = extractBlock(read('src/renderer/src/styles/commands.css'), '.commands__link {')
  assert.match(commandsLink, /display:\s*inline-flex;/)
  assert.match(commandsLink, /align-items:\s*center;/)
  assert.match(commandsLink, /min-height:\s*var\(--ctl-xs\);/)
  assert.match(commandsLink, /padding:\s*0 var\(--sp-1\);/)
  assert.match(commandsLink, /border-radius:\s*var\(--r-xs\);/)

  const marketplaceCss = read('src/renderer/src/styles/marketplace.css')
  assert.match(extractBlock(marketplaceCss, 'button.marketplace-card__repo {'), /cursor:\s*pointer;/)
  const repoHover = extractBlock(marketplaceCss, 'button.marketplace-card__repo:hover {')
  // A link's ink is the readable accent, not the raw brand colour: the pair is
  // derived so the text clears AA on both canvases.
  assert.match(repoHover, /color:\s*var\(--accent-text\);/)
  assert.match(repoHover, /text-decoration:\s*underline;/)
  assert.doesNotMatch(marketplaceCss, /(^|[\s,}])\.marketplace-card__repo:hover\b/m)

  const mcpHead = extractBlock(read('src/renderer/src/styles/mcp.css'), '.mcp__server-head {')
  assert.match(mcpHead, /flex-wrap:\s*wrap;/)
  assert.match(mcpHead, /row-gap:\s*var\(--sp-1\);/)

  const taskCss = read('src/renderer/src/styles/task-panel.css')
  const meta = extractBlock(taskCss, '.task-panel__section-meta {')
  assert.match(meta, /flex:\s*0 1 auto;/)
  assert.match(meta, /min-width:\s*0;/)
  const folder = extractBlock(taskCss, '.task-panel__section-folder {')
  assert.match(folder, /min-width:\s*0;/)
  assert.match(folder, /max-width:\s*100px;/)
})

test('ContextCard restores popover focus on retry and AppToast splits polite and assertive live regions', () => {
  const contextTsx = read('src/renderer/src/components/ContextCard.tsx')
  assert.match(
    contextTsx,
    /className="context-detail__retry"\s+onClick=\{\(event\) => \{[\s\S]*?event\.currentTarget\.closest<HTMLElement>\('\.context-popover'\)\?\.focus\(\)\s*onRetry\(\)\s*\}\}/
  )

  const toastTsx = read('src/renderer/src/components/AppToast.tsx')
  assert.match(
    toastTsx,
    /<div className="app-toast-layer" role="status" aria-live="polite" aria-atomic="true">\s*\{level !== 'error' \? toastCard : null\}\s*<\/div>/
  )
  assert.match(
    toastTsx,
    /<div className="app-toast-layer" role="alert" aria-live="assertive" aria-atomic="true">\s*\{level === 'error' \? toastCard : null\}\s*<\/div>/
  )
  const toastCard = toastTsx.slice(toastTsx.indexOf('const toastCard ='), toastTsx.indexOf('return ('))
  assert.doesNotMatch(toastCard, /role=\{level === 'error' \? 'alert' : undefined\}/)
})

test('image-canvas.css resolves all custom properties, truncates ask label, and keeps 24px bar/resize floors', () => {
  const tokensCss = read('src/renderer/src/styles/tokens.css')
  const css = read('src/renderer/src/styles/image-canvas.css')
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')

  assert.doesNotMatch(stripped, /var\(--danger\b/, 'undefined var(--danger) returned in image-canvas.css')
  assert.doesNotMatch(stripped, /\.canvas-send__layer\b/, 'retired .canvas-send__layer returned')
  assert.match(extractBlock(css, ".image-canvas [role='alert'] {"), /color:\s*var\(--status-danger\);/)

  const definedVars = new Set<string>()
  for (const source of [tokensCss.replace(/\/\*[\s\S]*?\*\//g, ''), stripped]) {
    for (const match of source.matchAll(/(--[a-z0-9-]+)\s*:/gi)) {
      definedVars.add(match[1])
    }
  }
  for (const match of stripped.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)) {
    assert.ok(definedVars.has(match[1]), `image-canvas.css references undefined custom property: ${match[1]}`)
  }

  const ask = extractBlock(css, '.image-canvas__ask {')
  assert.match(ask, /min-width:\s*0;/)
  assert.match(ask, /overflow:\s*hidden;/)
  assert.match(ask, /text-overflow:\s*ellipsis;/)
  assert.match(ask, /white-space:\s*nowrap;/)
  assert.match(extractBlock(css, '.image-canvas__ask svg {'), /flex-shrink:\s*0;/)

  const askLabel = extractBlock(css, '.image-canvas__ask-label {')
  assert.match(askLabel, /min-width:\s*0;/)
  assert.match(askLabel, /overflow:\s*hidden;/)
  assert.match(askLabel, /text-overflow:\s*ellipsis;/)
  assert.match(askLabel, /white-space:\s*nowrap;/)

  const bar = extractBlock(css, '.image-canvas__bar {', css.indexOf('gap: var(--sp-hair);'))
  assert.match(bar, /flex-wrap:\s*wrap;/)
  assert.match(bar, /row-gap:\s*var\(--sp-1\);/)

  // The colour control is the app picker's popover trigger now, not a native
  // input; the trigger keeps the same 24px floor in its place.
  const barControls = extractBlock(css, '.image-canvas__bar > .popover-wrap {')
  assert.match(barControls, /min-width:\s*var\(--ctl-xs\);/)
  assert.match(barControls, /min-height:\s*var\(--ctl-xs\);/)
  assert.doesNotMatch(stripped, /input\[type='color'\]/, 'the native colour input returned')

  const footer = extractBlock(css, '.image-canvas__footer {', css.indexOf('border-bottom: 1px solid var(--border-subtle);'))
  assert.match(footer, /flex-wrap:\s*wrap;/)
  assert.match(footer, /row-gap:\s*var\(--sp-1\);/)
  assert.match(css, /\.image-canvas__footer > span \{/)

  const narrowContainer = extractBlock(css, '@container (max-width: 400px) {')
  const narrowBtn = extractBlock(narrowContainer, '.image-canvas__footer .icon-btn {')
  assert.match(narrowBtn, /width:\s*clamp\(var\(--ctl-xs\),\s*7cqw,\s*var\(--ctl-sm\)\);/)
  assert.match(narrowBtn, /min-width:\s*var\(--ctl-xs\);/)
  assert.match(narrowBtn, /min-height:\s*var\(--ctl-xs\);/)

  const resize = extractBlock(css, ".image-canvas[data-tool='select'] .image-canvas__resize {")
  assert.match(resize, /width:\s*24px;/)
  assert.match(resize, /height:\s*24px;/)
  const resizeAfter = extractBlock(css, ".image-canvas[data-tool='select'] .image-canvas__resize::after {")
  assert.match(resizeAfter, /width:\s*13px;/)
  assert.match(resizeAfter, /height:\s*13px;/)

  const note = extractBlock(css, '.canvas-note {')
  assert.match(note, /max-height:\s*max\(calc\(50% - 20px\),\s*min\(220px,\s*calc\(100% - 16px\)\)\);/)
})

test('CanvasNotes traps Tab, prevents Escape default, and restores opener focus; CanvasSend portals to .modal-layer', () => {
  const notesTsx = read('src/renderer/src/components/CanvasNotes.tsx')
  const sendTsx = read('src/renderer/src/components/CanvasSend.tsx')
  const canvasTsx = read('src/renderer/src/components/ImageCanvas.tsx')

  assert.match(notesTsx, /onFallbackFocus\?:\s*\(\) => void/)
  assert.match(notesTsx, /const opener = document\.activeElement instanceof HTMLElement \? document\.activeElement : null/)
  assert.match(notesTsx, /if \(active && active !== document\.body && node && !node\.contains\(active\)\) return/)
  assert.match(notesTsx, /if \(opener\?\.isConnected\) opener\.focus\(\{ preventScroll: true \}\)\s*else fallbackRef\.current\?\.\(\)/)
  assert.match(notesTsx, /if \(event\.key === 'Escape'\) \{\s*event\.preventDefault\(\)\s*onClose\(\)\s*return\s*\}/)
  assert.match(notesTsx, /if \(event\.key === 'Tab' && dialog\.current\)/)
  assert.match(notesTsx, /event\.shiftKey && \(active === first \|\| active === dialog\.current \|\| !dialog\.current\.contains\(active\)\)/)
  assert.match(notesTsx, /!event\.shiftKey && \(active === last \|\| active === dialog\.current \|\| !dialog\.current\.contains\(active\)\)/)

  assert.match(sendTsx, /import \{ createPortal \} from 'react-dom'/)
  assert.match(
    sendTsx,
    /return createPortal\(\s*<div className="modal-layer" onMouseDown=\{\(event\) => \{\s*if \(event\.target === event\.currentTarget && !busy\.current && !sending\) onClose\(\)\s*\}\}/
  )
  assert.match(sendTsx, /document\.body\s*\)/)
  assert.doesNotMatch(sendTsx, /canvas-send__layer/)

  const closeEditor = extractBlock(canvasTsx, 'function closeEditor() {')
  assert.doesNotMatch(closeEditor, /stage\.current\?\.focus/)
  assert.match(canvasTsx, /onFallbackFocus=\{\(\) => stage\.current\?\.focus\(\{ preventScroll: true \}\)\}/)
  assert.match(canvasTsx, /const selectionCountId = useId\(\)/)
  assert.match(
    canvasTsx,
    /className="image-canvas__ask"[\s\S]{0,160}?aria-label=\{t\('Send to AI'\)\} aria-describedby=\{selectionCountId\}/
  )
  assert.match(canvasTsx, /<span className="image-canvas__ask-label">\{t\('Send to AI'\)\} · \{selection\.length\}<\/span>/)
  assert.match(canvasTsx, /<span id=\{selectionCountId\} className="sr-only">\{selection\.length\} \/ \{items\.length\}<\/span>/)
  assert.match(
    canvasTsx,
    /requestAnimationFrame\(\(\) => \{\s*if \(stage\.current\?\.isConnected && document\.activeElement === document\.body\) \{\s*stage\.current\.focus\(\{ preventScroll: true \}\)\s*\}\s*\}\)/
  )
  assert.match(canvasTsx, /<button type="button" className="image-viewer__zoom"/)
  assert.match(canvasTsx, /const persistBoard = useCallback\(/)
})

test('the canvas zoom chip opens a scale menu of preset ratios', () => {
  const canvasTsx = read('src/renderer/src/components/ImageCanvas.tsx')
  const i18n = read('src/renderer/src/lib/i18n.ts')
  const css = read('src/renderer/src/styles/image-canvas.css')
  // The chip names the reading and opens the menu; the percentage alone is no
  // longer a hidden reset.
  assert.match(
    canvasTsx,
    /className="image-viewer__zoom"[\s\S]{0,240}?title=\{t\('Canvas zoom'\)\}[\s\S]{0,80}?aria-haspopup="menu"/
  )
  assert.match(canvasTsx, /const ZOOM_RATIOS = \[0\.25, 0\.5, 0\.75, 1, 1\.25, 1\.5, 2, 3, 4\]/)
  assert.match(canvasTsx, /role="menuitemradio"/)
  assert.match(canvasTsx, /aria-checked=\{checked\}/)
  assert.match(canvasTsx, /setZoomRatio\(ratio\); close\(\)/)
  // A picked ratio keeps the viewport's centre where it is.
  assert.match(canvasTsx, /zoomAt\(old, \{ x: 0, y: 0 \}, ratio \/ old\.zoom\)/)
  assert.match(i18n, /'Canvas zoom': '画布缩放'/)
  assert.match(css, /\.image-canvas__zoom-menu \{[\s\S]{0,80}?min-width: 104px;/)
})

test('ToolCard handles settled standalone pictures, TurnArtifacts removes padding and announces failures, and ImageViewer guards Thumb/group semantics', () => {
  const toolTsx = read('src/renderer/src/components/ToolCard.tsx')
  const globalCss = read('src/renderer/src/styles/global.css')
  assert.match(
    toolTsx,
    /if \(standalone\) \{\s*if \(paths\.length > 0\) \{[\s\S]*?role="status"[\s\S]*?t\('Loading…'\)[\s\S]*?\}\s*return \([\s\S]*?tool__image-placeholder--compact[\s\S]*?role="status"[\s\S]*?t\('Image generation returned no images'\)/
  )
  const toolHoverIdx = globalCss.indexOf('.tool__image-item:hover .tool__image-actions')
  assert.ok(toolHoverIdx >= 0, '.tool__image-item:hover .tool__image-actions rule not found')
  const coarseMedia = extractBlock(
    globalCss,
    '@media (hover: none), (pointer: coarse), (any-pointer: coarse) {',
    toolHoverIdx
  )
  const coarseActions = extractBlock(coarseMedia, '.tool__image-actions {')
  assert.match(coarseActions, /opacity:\s*1;/)
  assert.match(coarseActions, /pointer-events:\s*auto;/)
  assert.match(globalCss, /\.tool__image-placeholder--compact \{/)

  const artifactsTsx = read('src/renderer/src/components/conversation/TurnArtifacts.tsx')
  const convCss = read('src/renderer/src/styles/conversation-stream.css')
  // The artifact card is the row itself, full width in the conversation column.
  assert.match(extractBlock(convCss, '.turn-artifacts__row {'), /width:\s*100%;/)
  assert.match(artifactsTsx, /title=\{file\.path\}/)
  assert.match(artifactsTsx, /<span className="sr-only">\{t\('This image could not be loaded\.'\)\}<\/span>/)

  const viewerTsx = read('src/renderer/src/components/ImageViewer.tsx')
  assert.match(viewerTsx, /role=\{onAdd \? 'group' : 'listbox'\}/)
  assert.match(
    viewerTsx,
    /aria-label=\{onAdd \? `\$\{t\('Pictures in this project'\)\} · \$\{t\('Add to canvas'\)\}` : t\('Pictures in this project'\)\}/
  )
  assert.match(viewerTsx, /const selector = onAdd \? 'button\.image-viewer__thumb' : '\[role="option"\]'/)
  assert.match(viewerTsx, /role=\{onAdd \? undefined : 'option'\}/)
  assert.match(viewerTsx, /aria-selected=\{onAdd \? undefined : image\.path === active\}/)
  assert.match(viewerTsx, /aria-label=\{onAdd \? `\$\{t\('Add to canvas'\)\} · \$\{image\.name\}` : undefined\}/)
  assert.match(viewerTsx, /data-active=\{onAdd \? undefined : image\.path === active\}/)

  const thumbStart = viewerTsx.indexOf('function Thumb({')
  assert.ok(thumbStart >= 0, 'Thumb function not found in ImageViewer.tsx')
  const thumbFn = viewerTsx.slice(thumbStart)
  assert.match(thumbFn, /const \[failed, setFailed\] = useState\(false\)/)
  assert.match(thumbFn, /setFailed\(!value\)/)
  assert.match(thumbFn, /onError=\{\(\) => \{\s*setData\(null\)\s*setFailed\(true\)\s*\}\}/)
  assert.match(thumbFn, /\{visible && failed \? <ImageOff size=\{16\} aria-hidden="true" \/> : null\}/)
})

test('ImageCanvas default pen color meets >= 4.5:1 WCAG AA contrast on dark #1d2027', () => {
  const canvasTsx = read('src/renderer/src/components/ImageCanvas.tsx')
  const penMatch = /const \[color, setColor\] = useState\('(#[0-9a-f]{6})'\)/i.exec(canvasTsx)
  assert.ok(penMatch, 'ImageCanvas default pen color state not found')
  const penHex = penMatch[1].toLowerCase()
  assert.equal(penHex, '#f95b4e')
  assert.notEqual(penHex, '#f34638')

  const tokensCss = read('src/renderer/src/styles/tokens.css')
  const darkTokens = readTokens(extractBlock(tokensCss, ':root {'))
  const surfaceRaised = resolveTokenColor(darkTokens, '--surface-raised')
  assert.equal(darkTokens.get('--surface-raised')?.toLowerCase(), '#1d2027')

  const ratio = contrastRatio(parseCssColor(penHex), surfaceRaised)
  assert.ok(ratio >= 4.5, `ImageCanvas default pen ${penHex} on #1d2027 (${ratio.toFixed(2)}:1) fell below 4.5:1`)
})
