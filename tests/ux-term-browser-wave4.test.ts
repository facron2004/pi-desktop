import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { app, dialog, ipcMain, shell } from 'electron'
import { findTextMatchInLine, registerIpc } from '../src/main/ipc'
import {
  buildTerminalTheme,
  DARK_ANSI_PALETTE,
  findTerminalUrlMatches,
  formatTerminalTabDisplays,
  LIGHT_ANSI_PALETTE,
  normalizeXtermColor,
  terminalMinimumContrastRatio
} from '../src/renderer/src/lib/terminal-theme'
import { resolveBrowserInput, stepBrowserZoomFactor } from '../src/renderer/src/components/BrowserView'

const root = process.cwd()
const read = (rel: string) => readFileSync(path.resolve(root, rel), 'utf8')

function relativeLuminance(hex: string): number {
  const clean = hex.replace(/^#/, '')
  const expanded = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean
  const [r, g, b] = [0, 2, 4]
    .map((offset) => parseInt(expanded.slice(offset, offset + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex)
  const l2 = relativeLuminance(bgHex)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

/* ------------------------------------------------------------------ *
 * Terminal: ANSI 16-color AA palettes, color-mix normalization, URLs,
 * tab displays, fontScale sync, and non-blocking exited bottom bar
 * ------------------------------------------------------------------ */

test('terminal 16-color ANSI palettes meet WCAG AA (>= 4.5:1) in both Dark and Light modes', () => {
  for (const [name, hex] of Object.entries(DARK_ANSI_PALETTE)) {
    const ratio = contrastRatio(hex, '#0d0f13')
    assert.ok(ratio >= 4.5, `DARK_ANSI_PALETTE.${name} (${hex}) contrast on #0d0f13 is ${ratio.toFixed(2)}:1 (< 4.5)`)
  }
  for (const [name, hex] of Object.entries(LIGHT_ANSI_PALETTE)) {
    const ratio = contrastRatio(hex, '#f2f2f2')
    assert.ok(ratio >= 4.5, `LIGHT_ANSI_PALETTE.${name} (${hex}) contrast on #f2f2f2 is ${ratio.toFixed(2)}:1 (< 4.5)`)
  }
})

test('normalizeXtermColor resolves color(srgb), CSS Color 4 rgb(), and rejects unresolved color-mix()', () => {
  assert.equal(normalizeXtermColor('color(srgb 0.949 0.949 0.949)', '#f2f2f2'), 'rgb(242, 242, 242)')
  assert.equal(normalizeXtermColor('color(srgb 0.2 0.4 0.8 / 0.35)', '#000000', true), 'rgba(51, 102, 204, 0.35)')
  assert.equal(normalizeXtermColor('color(srgb 0.2 0.4 0.8 / 0.35)', '#0d0f13', false), '#0d0f13')
  assert.equal(normalizeXtermColor('rgb(41 41 41 / 40%)', '#d8d8d8', true), 'rgba(41, 41, 41, 0.4)')
  assert.equal(normalizeXtermColor('color-mix(in srgb, var(--bg) 90%, black)', '#0d0f13'), '#0d0f13')

  const seenTokens: string[] = []
  const theme = buildTerminalTheme(false, (token, fallback) => {
    seenTokens.push(token)
    return fallback
  })
  assert.ok(seenTokens.includes('--selection-bg'), 'terminal theme must read --selection-bg instead of --accent-soft')
  assert.equal(seenTokens.includes('--accent-soft'), false)
  assert.equal(theme.brightWhite, LIGHT_ANSI_PALETTE.brightWhite)
  assert.equal(theme.cursorAccent, theme.background)
  assert.equal(terminalMinimumContrastRatio(false), 4.5)
  assert.equal(terminalMinimumContrastRatio(true), 7)
})

test('terminal URL matching strips trailing punctuation and tab displays disambiguate duplicates with cwd', () => {
  const urls = findTerminalUrlMatches('Local: (http://localhost:5173/api?x=1). Docs: https://example.com/a_(b), done!')
  assert.deepEqual(
    urls.map((u) => u.url),
    ['http://localhost:5173/api?x=1', 'https://example.com/a_(b)']
  )

  const displays = formatTerminalTabDisplays(
    [
      { key: 't1', label: 'PowerShell', cwd: 'C:/work/frontend' },
      { key: 't2', label: 'PowerShell', cwd: 'C:/work/backend' },
      { key: 't3', label: 'PowerShell', cwd: 'C:/work/backend' }
    ],
    'Terminal'
  )
  assert.equal(displays.get('t1')?.text, 'PowerShell · frontend')
  assert.equal(displays.get('t1')?.title, 'PowerShell · frontend — C:/work/frontend')
  assert.equal(displays.get('t2')?.text, 'PowerShell · backend (1)')
  assert.equal(displays.get('t3')?.text, 'PowerShell · backend (2)')
})

test('TerminalPanel syncs presets/tone/fontScale, registers URL link provider, and docks exited overlay at bottom', () => {
  const tsx = read('src/renderer/src/components/TerminalPanel.tsx')
  const css = read('src/renderer/src/styles/terminal.css')

  assert.match(tsx, /\[isDark, themePreset, accentColor, customBg, customFg, themeTone\]/)
  assert.match(tsx, /term\.options\.fontSize = nextSize/)
  assert.match(tsx, /term\.registerLinkProvider\(/)
  assert.match(tsx, /openResolvedUrl\(uri\)/)
  assert.match(tsx, /disabled=\{exited !== null \|\| error !== null\}/)
  assert.match(tsx, /className="terminal__overlay terminal__overlay--exited"/)
  assert.match(tsx, /starting && !error && exited === null[\s\S]{0,180}?t\('Starting the terminal…'\)/)
  assert.match(css, /\.terminal__overlay--exited\s*\{[\s\S]*?inset:\s*auto 0 0 0;[\s\S]*?flex-direction:\s*row;/)
})

/* ------------------------------------------------------------------ *
 * Tool panel under Settings: concealed, not unmounted
 * ------------------------------------------------------------------ */

test('Settings conceals the tools panel instead of unmounting it, so a terminal is not killed and the browser survives', () => {
  const appSource = read('src/renderer/src/App.tsx')
  const toolPanel = read('src/renderer/src/components/ToolPanel.tsx')
  const terminal = read('src/renderer/src/components/TerminalPanel.tsx')

  // The panel used to be unmounted for the settings page
  // (`panelMounted && deskPage !== 'settings' ?`), which tore down everything
  // its live pages hold: TerminalPanel's effect cleanup kills the PTY, the
  // browser's guest is destroyed and the side chat loses its state. It now
  // stays mounted for the whole app run and Settings only conceals it — the
  // settings screen already spans every grid track, so nothing is drawn beside
  // it either way.
  assert.doesNotMatch(
    appSource,
    /panelMounted && deskPage !== 'settings' \?/,
    'the panel is still unmounted for the settings page'
  )
  assert.match(appSource, /\{panelMounted \? \(\s*<>/, 'the panel is not rendered for the whole app run')
  assert.match(
    appSource,
    /concealed=\{panelConcealed \|\| deskPage === 'settings'\}/,
    'the settings page does not conceal the panel it covers'
  )
  // A desk page still folds the panel the way every other one does, and the
  // overlay scrim is never painted over the settings page in the exit window.
  assert.match(appSource, /if \(deskPage\) setChangesOpen\(false\)/)
  assert.match(appSource, /inspectorOverlay && !panelConcealed && deskPage !== 'settings'/)

  // Concealed means hidden and inert, not unmounted: the tabs and the pages
  // they hold (the terminal above all) keep running while the column is folded.
  assert.match(toolPanel, /hidden=\{concealed\}/)
  assert.match(toolPanel, /inert=\{concealed \|\| undefined\}/)

  // The PTY is killed from the effect's cleanup — the only place — so keeping
  // the panel mounted is exactly what keeps a shell and its output alive
  // across a visit to Settings and back.
  assert.match(
    terminal,
    /const id = sessionRef\.current\s*sessionRef\.current = null\s*lastSizeRef\.current = null\s*if \(id\) void window\.pi\.terminal\.kill\(id\)/
  )
})

/* ------------------------------------------------------------------ *
 * BrowserView: URL resolution, zoom math, retry, Escape, Stop, hint
 * ------------------------------------------------------------------ */

test('resolveBrowserInput handles :port, IPv4, bounded localhost, queries/hashes, and bare filenames', () => {
  assert.equal(resolveBrowserInput('localhost:3000'), 'http://localhost:3000')
  assert.equal(resolveBrowserInput('localhost:3000/api?a=1#top'), 'http://localhost:3000/api?a=1#top')
  assert.equal(resolveBrowserInput('[::1]:5173'), 'http://[::1]:5173')
  assert.equal(resolveBrowserInput('localhost-app.com'), 'https://localhost-app.com')
  assert.equal(resolveBrowserInput('192.168.1.5:3000'), 'http://192.168.1.5:3000')
  assert.equal(resolveBrowserInput('0.0.0.0:8000'), 'http://0.0.0.0:8000')
  assert.equal(resolveBrowserInput('192.168.1.1'), 'http://192.168.1.1')
  assert.equal(resolveBrowserInput('app.example.com:8443/api'), 'https://app.example.com:8443/api')
  assert.equal(resolveBrowserInput('github.com?tab=stars'), 'https://github.com?tab=stars')
  assert.equal(resolveBrowserInput('github.com#readme'), 'https://github.com#readme')
  assert.match(resolveBrowserInput('package.json'), /^https:\/\/www\.google\.com\/search\?q=package\.json$/)
  assert.match(resolveBrowserInput('v0.11.29'), /^https:\/\/www\.google\.com\/search\?q=v0\.11\.29$/)
  assert.match(resolveBrowserInput('index.ts'), /^https:\/\/www\.google\.com\/search\?q=index\.ts$/)
  assert.equal(resolveBrowserInput('https://example.com/path'), 'https://example.com/path')

  assert.equal(stepBrowserZoomFactor(1, 1), 1.1)
  assert.equal(stepBrowserZoomFactor(1, -1), 0.9)
  assert.equal(stepBrowserZoomFactor(2, 1), 2)
  assert.equal(stepBrowserZoomFactor(0.5, -1), 0.5)
})

test('BrowserView defers initial load, retries failure.url, guards Escape, stops loading, zooms, copies URL, and positions hint', () => {
  const tsx = read('src/renderer/src/components/BrowserView.tsx')
  const css = read('src/renderer/src/styles/browser-and-images.css')

  assert.doesNotMatch(tsx, /const HOME = 'https:\/\/www\.google\.com\/'/)
  assert.match(tsx, /const targetUrl = failure\?\.url/)
  assert.match(tsx, /if \(event\.key !== 'Escape'\) return[\s\S]{0,120}?event\.preventDefault\(\)[\s\S]{0,120}?setAddress\(loaded\)/)
  assert.match(tsx, /t\(loading \? 'Stop loading' : 'Reload'\)/)
  assert.match(tsx, /view\.stop\(\)/)
  assert.match(tsx, /window\.pi\?\.browser\?\.onShortcut/)
  assert.match(tsx, /setZoomFactor\(clamped\)/)
  assert.match(tsx, /t\('Copy URL'\)/)
  assert.match(tsx, /t\('URL copied'\)/)
  assert.match(css, /\.browser-pane\s*\{[\s\S]*?position:\s*relative;/)
})

test('BrowserView resets stale navigation state across request/remount and shows loading hint before first paint', () => {
  const tsx = read('src/renderer/src/components/BrowserView.tsx')
  const css = read('src/renderer/src/styles/browser-and-images.css')

  assert.match(tsx, /setLoaded\(''\)\s*setCanBack\(false\)\s*setCanForward\(false\)\s*setLoading\(true\)/)
  assert.match(
    tsx,
    /!loaded && !failure \? \(\s*loading \?[\s\S]{0,180}?browser-pane__hint--loading[\s\S]{0,180}?t\('Loading…'\)[\s\S]{0,220}?browser-pane__hint[\s\S]{0,120}?Type an address above to open a page\./
  )
  assert.match(css, /\.browser-pane__hint--loading/)
})

/* ------------------------------------------------------------------ *
 * ImageViewer: pan, wheel zoom, Copy image, fallback meta, spinner,
 * SVG & saveCopy guards, and narrow-width wrap
 * ------------------------------------------------------------------ */

test('ImageViewer supports drag-pan, wheel zoom, Copy image, activeMeta fallback, loading spinner, SVG/save guards, and 360px wrap', () => {
  const tsx = read('src/renderer/src/components/ImageViewer.tsx')
  const css = read('src/renderer/src/styles/browser-and-images.css')

  assert.match(tsx, /draggable=\{false\}/)
  assert.match(tsx, /onPointerDown=/)
  // The wheel is listened to on the stage node itself, so it can be
  // non-passive and stop the page from scrolling under the picture.
  assert.match(tsx, /addEventListener\('wheel', onWheel, \{ passive: false \}\)/)
  assert.match(tsx, /new ClipboardItem\(\{ 'image\/png': blob \}\)/)
  assert.match(tsx, /const activeMeta: ProjectImage \| null =[\s\S]{0,120}?activeInfo \?\?/)
  assert.match(tsx, /loadingImage \?/)
  assert.match(tsx, /natural && natural\.width > 0 && natural\.height > 0/)
  assert.match(tsx, /const isSvg = Boolean\(activeMeta && \/\\\.svg\$\/i\.test\(activeMeta\.path\)\)/)
  assert.match(tsx, /disabled=\{isSvg\}/)
  assert.match(tsx, /if \(savingRef\.current\) return/)
  assert.match(tsx, /if \(key === 'Escape'\) \{[\s\S]{0,120}?event\.preventDefault\(\)[\s\S]{0,60}?setZoom\('fit'\)/)
  assert.match(css, /\.image-viewer__stage\[data-zoom='custom'\]\s*\{[\s\S]*?cursor:\s*grab;/)
  assert.match(css, /\.image-viewer__stage\[data-panning='true'\]\s*\{[\s\S]*?cursor:\s*grabbing;/)
  assert.match(css, /\.image-viewer__meta\s*\{[\s\S]*?flex-wrap:\s*wrap;/)
  assert.match(css, /\.image-viewer__actions\s*\{[\s\S]*?gap:\s*var\(--sp-hair\);/)
})

/* ------------------------------------------------------------------ *
 * Main IPC: HTML browser routing, image openPath, imagesOnly pickFiles,
 * multi-folder workspaces:remove, and Unicode case-fold text search
 * ------------------------------------------------------------------ */

test('findTextMatchInLine resolves exact original UTF-16 offsets across length-changing Unicode case folds', () => {
  const line1 = '  İzmir hello world'
  const m1 = findTextMatchInLine(line1, 'hello')
  assert.deepEqual(m1, { start: 8, length: 5 })
  assert.equal(line1.slice(m1!.start, m1!.start + m1!.length), 'hello')

  const line2 = '  İzmir'
  const m2 = findTextMatchInLine(line2, 'İzmir'.toLowerCase())
  assert.deepEqual(m2, { start: 2, length: 5 })
  assert.equal(line2.slice(m2!.start, m2!.start + m2!.length), 'İzmir')

  const line3 = 'İx'
  const m3 = findTextMatchInLine(line3, 'x')
  assert.deepEqual(m3, { start: 1, length: 1 })
  assert.equal(line3.slice(m3!.start, m3!.start + m3!.length), 'x')
})

test('IPC routes HTML exports to shell.openPath, permits workspace images while blocking SVG/exec, filters pickFiles imagesOnly, and stops all folders on workspaces:remove', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'pi-wave4-ipc-'))
  const userData = path.join(base, 'userdata')
  const wsA = path.join(base, 'ws-a')
  const wsB = path.join(base, 'ws-b')
  const wsBExtra = path.join(base, 'ws-b-extra')
  const outsideDir = path.join(base, 'outside')
  const pngA = path.join(wsA, 'shot.png')
  const pngB = path.join(wsBExtra, 'deliverable.png')
  const svgA = path.join(wsA, 'vector.svg')
  const htmlA = path.join(wsA, 'chat.html')
  const outsidePng = path.join(outsideDir, 'secret.png')
  const txtA = path.join(wsA, 'notes.txt')

  const originalGetPath = app.getPath
  const originalOpenPath = shell.openPath
  const originalShowOpenDialog = dialog.showOpenDialog

  const opened: string[] = []
  const stoppedCwds: string[] = []
  const disposedCwds: string[] = []
  let lastOpenDialogOptions: Electron.OpenDialogOptions | undefined

  try {
    for (const dir of [userData, wsA, wsB, wsBExtra, outsideDir]) mkdirSync(dir, { recursive: true })
    writeFileSync(pngA, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    writeFileSync(pngB, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    writeFileSync(outsidePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    writeFileSync(svgA, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8')
    writeFileSync(htmlA, '<html><body>hi</body></html>', 'utf8')
    writeFileSync(txtA, 'hello', 'utf8')

    app.getPath = () => userData
    shell.openPath = async (target: string) => {
      opened.push(target)
      return ''
    }
    ;(dialog as unknown as { showOpenDialog: (...args: unknown[]) => Promise<{ canceled: boolean; filePaths: string[] }> }).showOpenDialog =
      async (opts: Electron.OpenDialogOptions) => {
        lastOpenDialogOptions = opts
        return { canceled: false, filePaths: [pngA, txtA] }
      }

    const workspaces = [
      { id: 'ws-a', path: wsA, name: 'A', lastOpenedAt: 1 },
      { id: 'ws-b', path: wsB, folders: [wsB, wsBExtra, wsB], name: 'B', lastOpenedAt: 2 }
    ]

    const anyIpc = ipcMain as any
    anyIpc._reset()
    registerIpc({
      supervisor: {
        stopCwd: async (cwd: string) => {
          stoppedCwds.push(cwd)
        }
      } as any,
      settings: {
        get: () => ({
          activeWorkspaceId: 'ws-a',
          defaultFileOpener: 'vscode',
          workspaces
        }),
        removeWorkspace: () => ({ activeWorkspaceId: 'ws-a', defaultFileOpener: 'vscode', workspaces: [workspaces[0]] })
      } as any,
      getWindow: () => null,
      terminals: {
        create: () => {},
        disposeCwd: async (cwd: string) => {
          disposedCwds.push(cwd)
        }
      } as any
    } as any)

    // 1. HTML routes straight to shell.openPath (browser) even when defaultFileOpener is 'vscode'
    assert.equal(await anyIpc._invoke('shell:openPath', {}, htmlA), '')
    // 2. Raster images in active AND registered sibling multi-folder workspaces open via shell.openPath
    assert.equal(await anyIpc._invoke('shell:openPath', {}, pngA), '')
    assert.equal(await anyIpc._invoke('shell:openPath', {}, pngB), '')
    assert.deepEqual(opened, [htmlA, pngA, pngB])
    // 3. SVG inside workspace stays blocked; outside images stay blocked
    assert.equal(
      await anyIpc._invoke('shell:openPath', {}, svgA),
      'Only an exported document can be opened from here.'
    )
    assert.equal(
      await anyIpc._invoke('shell:openPath', {}, outsidePng),
      'Path is not available inside the open project.'
    )

    // 4. dialog:pickFiles with imagesOnly sets dialog filters and omits non-images
    const picked = await anyIpc._invoke('dialog:pickFiles', {}, wsA, 1024 * 1024, { imagesOnly: true })
    assert.ok(Array.isArray(lastOpenDialogOptions?.filters) && lastOpenDialogOptions.filters.length === 1)
    assert.equal(picked.length, 1)
    assert.equal(picked[0]?.kind, 'image')

    // 4b. the Pi CLI picker asks for one file, names the launcher shapes it
    // accepts, and hands back the chosen absolute path for the settings row.
    assert.equal(await anyIpc._invoke('dialog:pickPiCli', {}, wsA), pngA)
    assert.deepEqual(lastOpenDialogOptions?.properties, ['openFile'])
    assert.equal(lastOpenDialogOptions?.filters?.[0]?.name, 'Pi CLI')
    assert.ok(lastOpenDialogOptions?.filters?.[0]?.extensions?.includes('cmd'))
    assert.ok(lastOpenDialogOptions?.filters?.[0]?.extensions?.includes('js'))

    // 5. workspaces:remove stops processes for every unique folder in workspace.folders
    await anyIpc._invoke('workspaces:remove', {}, 'ws-b')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(stoppedCwds.sort(), [wsB, wsBExtra].sort())
    assert.deepEqual(disposedCwds.sort(), [wsB, wsBExtra].sort())
  } finally {
    app.getPath = originalGetPath
    shell.openPath = originalOpenPath
    dialog.showOpenDialog = originalShowOpenDialog
    rmSync(base, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ *
 * Setup HTML contrast, busy guards, focus, validation, and locale
 * ------------------------------------------------------------------ */

test('setup/index.html meets WCAG AA contrast in both Light and Dark modes and hardens async/focus/locale', () => {
  const html = read('setup/index.html')
  const token = (name: string): string => {
    const match = html.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{3,6})`))
    assert.ok(match, `missing CSS token ${name}`)
    return match[1]
  }

  // Light mode contrast checks
  const paperLight = token('--paper-light')
  const cardLight = token('--card-light')
  const faintLight = token('--faint-light')
  const coralLight = token('--brand-coral-light')
  const coralTextLight = token('--brand-coral-text-light')
  assert.ok(contrastRatio(faintLight, paperLight) >= 4.5, 'light --faint on --paper must clear 4.5:1')
  assert.ok(contrastRatio(faintLight, cardLight) >= 4.5, 'light --faint on --card must clear 4.5:1')
  assert.ok(contrastRatio('#ffffff', coralLight) >= 4.5, 'white on light --brand-coral must clear 4.5:1')
  assert.ok(contrastRatio(coralTextLight, paperLight) >= 4.5, 'light --brand-coral-text on --paper must clear 4.5:1')

  // Dark mode contrast checks
  const paperDark = token('--paper-dark')
  const cardDark = token('--card-dark')
  const faintDark = token('--faint-dark')
  const coralDark = token('--brand-coral-dark')
  const coralTextDark = token('--brand-coral-text-dark')
  const blueDark = token('--brand-blue-dark')
  const blueTextDark = token('--brand-blue-text-dark')
  assert.ok(contrastRatio(faintDark, paperDark) >= 4.5, 'dark --faint on --paper must clear 4.5:1')
  assert.ok(contrastRatio(faintDark, cardDark) >= 4.5, 'dark --faint on --card must clear 4.5:1')
  assert.ok(contrastRatio('#ffffff', coralDark) >= 4.5, 'white on dark --brand-coral must clear 4.5:1')
  assert.ok(contrastRatio(coralTextDark, paperDark) >= 4.5, 'dark --brand-coral-text on --paper must clear 4.5:1')
  assert.ok(contrastRatio('#ffffff', blueDark) >= 4.5, 'white on dark --brand-blue must clear 4.5:1')
  assert.ok(contrastRatio(blueTextDark, paperDark) >= 4.5, 'dark --brand-blue-text on --paper must clear 4.5:1')

  // Focus, async busy guards, try/finally, raw path validation, and EN/zh-CN localization
  assert.match(html, /function focusActiveStep\(/)
  assert.match(html, /function applyLocale\(/)
  assert.match(html, /if \(state\.busy\) return/)
  assert.match(html, /finally \{\s*setBusy\(false\)/)
  assert.match(html, /const rawChoice = fromLocation \? inputValue/)
  assert.match(html, /id="finish-error"/)
})

/* ------------------------------------------------------------------ *
 * Resizers & First-run Onboarding
 * ------------------------------------------------------------------ */

test('resizers avoid snap-back, clamp persisted widths, guard right-click, reset on double-click, and hide when maximized', () => {
  const appSource = read('src/renderer/src/App.tsx')
  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  const toolPanel = read('src/renderer/src/components/ToolPanel.tsx')
  const inspector = read('src/renderer/src/components/InspectorPanel.tsx')

  assert.match(appSource, /updateSettings\(\{ drawerWidth: clamped \}\)\.finally\(/)
  assert.match(appSource, /updateSettings\(\{ sidebarWidth: clamped \}\)\.finally\(/)
  assert.match(appSource, /clampWidth\(savedDrawerWidth, PANEL_MIN_WIDTH, PANEL_MAX_WIDTH\)/)
  assert.match(appSource, /clampWidth\(savedSidebarWidth, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH\)/)

  assert.match(sidebar, /if \(!onResize \|\| event\.button !== 0\) return/)
  assert.match(sidebar, /const step = event\.shiftKey \? 48 : 16/)
  assert.match(sidebar, /onDoubleClick=\{resetWidth\}/)
  assert.match(sidebar, /onBlur=\{commitKeyboardResize\}/)

  assert.match(toolPanel, /if \(!onResize \|\| event\.button !== 0\) return/)
  assert.match(toolPanel, /\{onResize && !maximized \?/)
  assert.match(toolPanel, /onDoubleClick=\{resetWidth\}/)

  assert.match(inspector, /if \(!onResize \|\| event\.button !== 0\) return/)
  assert.match(inspector, /onDoubleClick=\{resetWidth\}/)
})

test('first-run onboarding handles zero configured models cleanly in Welcome and TopBar and routes pi:open-settings page', () => {
  const welcome = read('src/renderer/src/components/Welcome.tsx')
  const topBar = read('src/renderer/src/components/TopBar.tsx')
  const appSource = read('src/renderer/src/App.tsx')
  const errorNotice = read('src/renderer/src/components/conversation/ErrorNotice.tsx')

  assert.match(topBar, /t\('No models configured yet'\)/)
  assert.match(topBar, /t\('Open Models settings'\)/)
  assert.match(topBar, /detail: \{ page: 'models' \}/)

  assert.match(welcome, /t\('Set up a model provider in Settings to start chatting\.'\)/)
  assert.match(welcome, /t\('Open Models settings'\)/)
  assert.match(welcome, /<ThreadErrorBanner[\s\S]{0,240}?retrying=\{status === 'starting'\}/)
  assert.match(errorNotice, /<button\s+type="button"\s+className="icon-btn thread-error-banner__dismiss"/)

  assert.match(appSource, /SETTINGS_PAGE_IDS\.includes\(page\) \? page : 'general'/)
  assert.match(appSource, /window\.pi\?\.browser\?\.onShortcut/)
})
