import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { contrastRatio, type Rgba } from '../src/renderer/src/lib/accent-ink'
import {
  buildMermaidThemeVariables,
  prepareMermaidSvgForDownload,
  readMermaidSvgSize,
  type MermaidPalette
} from '../src/renderer/src/lib/mermaid'
import { previewAnchor } from '../src/renderer/src/components/conversation/FileChangeRow'
import { sliceLogTail } from '../src/renderer/src/components/conversation/LogOutput'
import { formatBreakdownTokens, formatContextTokens } from '../src/renderer/src/components/ContextPanel'
import { highlightCode } from '../src/renderer/src/lib/highlight'

const read = (rel: string): string => readFileSync(path.resolve(process.cwd(), rel), 'utf8')

function parseHex(hex: string): Pick<Rgba, 'r' | 'g' | 'b'> {
  const clean = hex.trim()
  assert.match(clean, /^#[0-9a-f]{6}$/i, `expected 6-digit hex, got ${hex}`)
  return {
    r: Number.parseInt(clean.slice(1, 3), 16),
    g: Number.parseInt(clean.slice(3, 5), 16),
    b: Number.parseInt(clean.slice(5, 7), 16)
  }
}

const DARK_PALETTE: MermaidPalette = {
  background: '#16181d',
  surface: '#111317',
  surfaceRaised: '#1d2027',
  surfaceSunken: '#0d0f13',
  text: '#f2f4f8',
  textMuted: '#9da4b2',
  textFaint: '#868e9e',
  border: 'rgba(255, 255, 255, 0.1)',
  borderStrong: 'rgba(255, 255, 255, 0.17)',
  accent: '#4c9aff',
  accentContrast: '#080b11',
  accentSoft: 'rgba(76, 154, 255, 0.14)',
  success: '#4ade80',
  warning: '#f59e0b',
  danger: '#f87171',
  fontFamily: 'system-ui, sans-serif',
  shadow: 'rgba(0, 0, 0, 0.34)',
  series: ['#4c9aff', '#4ade80', '#f59e0b', '#f87171', '#a78bfa', '#f472b6', '#fb923c', '#facc15']
}

const LIGHT_PALETTE: MermaidPalette = {
  background: '#ffffff',
  surface: '#f8f8f8',
  surfaceRaised: '#ffffff',
  surfaceSunken: '#f2f2f2',
  text: '#242424',
  textMuted: '#686868',
  textFaint: '#666666',
  border: 'rgba(15, 23, 42, 0.12)',
  borderStrong: 'rgba(15, 23, 42, 0.19)',
  accent: '#292929',
  accentContrast: '#ffffff',
  accentSoft: '#ededed',
  success: '#147236',
  warning: '#9c4306',
  danger: '#b91c1c',
  fontFamily: 'system-ui, sans-serif',
  shadow: 'rgba(15, 23, 42, 0.12)',
  series: ['#292929', '#147236', '#9c4306', '#b91c1c', '#7c3aed', '#db2777', '#c2410c', '#a16207']
}

const NORD_LIGHT_PALETTE: MermaidPalette = {
  ...LIGHT_PALETTE,
  background: '#eceff4',
  accent: '#88c0d0',
  accentContrast: '#080b11',
  series: ['#88c0d0', '#147236', '#9c4306', '#b91c1c']
}

test('#79-1: Mermaid Quadrant, Gantt, Pie and cScale variables meet WCAG AA contrast', () => {
  for (const [name, palette] of [
    ['dark', DARK_PALETTE],
    ['light', LIGHT_PALETTE]
  ] as const) {
    const vars = buildMermaidThemeVariables(palette)
    // Quadrant point labels sit on quadrant surfaces, so they must use `text`, not `accentContrast`.
    assert.equal(vars.quadrantPointTextFill, palette.text, `${name} quadrantPointTextFill`)
    assert.equal(vars.taskTextOutsideColor, palette.text, `${name} taskTextOutsideColor`)

    const taskInk = parseHex(vars.taskTextDarkColor)
    for (const fill of [palette.accent, palette.success, palette.danger]) {
      const ratio = contrastRatio(taskInk, parseHex(fill))
      assert.ok(ratio >= 4.5, `${name} taskTextDarkColor ${vars.taskTextDarkColor} on ${fill} is ${ratio.toFixed(2)}:1`)
    }

    const pieInk = parseHex(vars.pieSectionTextColor)
    for (const fill of palette.series) {
      const ratio = contrastRatio(pieInk, parseHex(fill))
      assert.ok(ratio >= 4.5, `${name} pieSectionTextColor ${vars.pieSectionTextColor} on ${fill} is ${ratio.toFixed(2)}:1`)
    }

    palette.series.forEach((fill, index) => {
      const labelHex = vars[`cScaleLabel${index}`]
      const ratio = contrastRatio(parseHex(labelHex), parseHex(fill))
      assert.ok(ratio >= 4.5, `${name} cScaleLabel${index} (${labelHex}) on ${fill} is ${ratio.toFixed(2)}:1`)
    })
  }

  // Mixed-luminance series (Nord Light pale cyan accent + dark green success) picks per-slot ink.
  const nordVars = buildMermaidThemeVariables(NORD_LIGHT_PALETTE)
  assert.ok(contrastRatio(parseHex(nordVars.cScaleLabel0), parseHex('#88c0d0')) >= 4.5)
  assert.ok(contrastRatio(parseHex(nordVars.cScaleLabel1), parseHex('#147236')) >= 4.5)
  assert.notEqual(nordVars.cScaleLabel0, nordVars.cScaleLabel1)
})

test('#79-1: readMermaidSvgSize rejects percentage dimensions and download rect matches negative viewBox', () => {
  assert.deepEqual(
    readMermaidSvgSize('<svg width="100%" height="240" viewBox="0 0 640 240"></svg>'),
    { width: 640, height: 240 }
  )
  assert.deepEqual(readMermaidSvgSize('<svg width="320px" height="180.5px"></svg>'), {
    width: 320,
    height: 180.5
  })
  assert.equal(readMermaidSvgSize('<svg width="100%" height="50%"></svg>'), null)

  const shifted = prepareMermaidSvgForDownload(
    '<svg viewBox="-120 -80 400 300"><g/></svg>',
    '#16181d'
  )
  assert.match(shifted, /<rect x="-120" y="-80" width="400" height="300" fill="#16181d"\/>/)
})

test('#79-2: loadMermaid clears failed import promises and MermaidDiagram adds Retry, keyboard zoom, and copy toast', () => {
  const renderer = read('src/renderer/src/lib/mermaid-renderer.ts')
  assert.match(renderer, /\.catch\(\(error\) => \{\s*mermaidPromise = null\s*throw error\s*\}\)/)

  const diagram = read('src/renderer/src/components/MermaidDiagram.tsx')
  assert.match(diagram, /const \[retryToken, setRetryToken\] = useState\(0\)/)
  assert.match(diagram, /t\('Try again'\)/)
  assert.match(diagram, /<pre className="mermaid-diagram__error-message">\{t\(message\)\}<\/pre>/)
  assert.match(diagram, /const canZoom = Boolean\(svg && size && !error\)/)
  assert.match(diagram, /const canExport = Boolean\(svg && !error\)/)
  assert.match(diagram, /event\.key === '\+' \|\| event\.key === '='/)
  assert.match(diagram, /event\.key === '-' \|\| event\.key === '_'/)
  assert.match(diagram, /event\.key === '0'/)
  assert.match(diagram, /showToast\(t\('The clipboard is not available'\), 'error'\)/)
})

test('#79-3: HoverTip rejects zero-sized/unrendered hosts, watches body disconnects, and releases on scroll', () => {
  const hoverTip = read('src/renderer/src/components/HoverTip.tsx')
  assert.match(hoverTip, /currentHost\.getClientRects\(\)\.length === 0/)
  assert.match(hoverTip, /rect\.width === 0 && rect\.height === 0/)
  // The body observer may watch more than the tree (the attributes that hide a
  // host), but it must still watch the tree.
  assert.match(
    hoverTip,
    /disconnectObserver\.observe\(document\.body, \{[\s\S]{0,160}?childList: true,[\s\S]{0,160}?subtree: true/
  )
  assert.match(hoverTip, /const onPointerMove = \(event: PointerEvent\) => \{[\s\S]{0,200}?!host\.isConnected/)
  assert.match(hoverTip, /const onScroll = \(\) => \{[\s\S]{0,200}?if \(state\.host\) release\(state\.host\)/)
})

test('#79-4: Popover respects defaultPrevented on Escape and ModelPicker clears query, clamps highlight, and handles Home/End', () => {
  const popover = read('src/renderer/src/components/Popover.tsx')
  assert.match(popover, /if \(event\.key !== 'Escape'\) return\s*if \(event\.defaultPrevented\) return/)

  const topBar = read('src/renderer/src/components/TopBar.tsx')
  assert.match(topBar, /if \(modelQuery\) \{\s*setModelQuery\(''\)\s*setHighlighted\(0\)\s*searchInputRef\.current\?\.focus\(\)\s*return\s*\}/)
  assert.match(topBar, /Math\.min\(current, displayModels\.length - 1\)/)
  assert.match(topBar, /if \(event\.key === 'Home' \|\| event\.key === 'End'\)/)
  assert.match(topBar, /onFocus=\{\(event\) => \{\s*setHighlighted\(modelIndex\)\s*enter\(event\)\s*\}\}/)
  assert.match(topBar, /updating \? ` · \$\{t\('Updating…'\)\}` : ''/)
  assert.match(topBar, /title=\{updating \? \[triggerTitle, t\('Updating…'\)\]\.filter\(Boolean\)\.join\(' · '\) : triggerTitle\}/)
})

test('#79-5: previewAnchor flips below near window shell top and FileChangeSummary adds close grace + Escape', () => {
  const prevWindow = (globalThis as Record<string, unknown>).window
  const prevDocument = (globalThis as Record<string, unknown>).document
  const prevHTMLElement = (globalThis as Record<string, unknown>).HTMLElement
  try {
    class FakeElement {
      getBoundingClientRect() {
        return { bottom: 36 }
      }
    }
    ;(globalThis as Record<string, unknown>).HTMLElement = FakeElement
    ;(globalThis as Record<string, unknown>).window = { innerWidth: 1000, innerHeight: 600 }
    ;(globalThis as Record<string, unknown>).document = {
      querySelector: () => new FakeElement()
    }
    const nearTopRow = {
      getBoundingClientRect: () => ({ left: 100, top: 60, bottom: 88, width: 400, height: 28 }),
      closest: () => ({ getBoundingClientRect: () => ({ left: 100, width: 500 }) })
    } as unknown as HTMLElement
    const below = previewAnchor(nearTopRow)
    assert.equal(below.top, 94)
    assert.equal(below.bottom, undefined)
    assert.ok(below.maxHeight <= 600 - 88 - 12 - 6)

    const lowerRow = {
      getBoundingClientRect: () => ({ left: 100, top: 450, bottom: 478, width: 400, height: 28 }),
      closest: () => ({ getBoundingClientRect: () => ({ left: 100, width: 500 }) })
    } as unknown as HTMLElement
    const above = previewAnchor(lowerRow)
    assert.equal(above.bottom, 600 - 450 + 6)
    assert.equal(above.top, undefined)
  } finally {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window
    else (globalThis as Record<string, unknown>).window = prevWindow
    if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document
    else (globalThis as Record<string, unknown>).document = prevDocument
    if (prevHTMLElement === undefined) delete (globalThis as Record<string, unknown>).HTMLElement
    else (globalThis as Record<string, unknown>).HTMLElement = prevHTMLElement
  }

  const summary = read('src/renderer/src/components/FileChangeSummary.tsx')
  assert.match(summary, /PREVIEW_CLOSE_DELAY_MS/)
  assert.match(summary, /if \(event\.key !== 'Escape'\) return\s*event\.preventDefault\(\)/)
  assert.match(summary, /document\.addEventListener\('keydown', onKeyDown, true\)/)
})

test('#79-6: DiffView single-row unified nav, unique blockKey, InspectorPanel key, and wider gutters', () => {
  const diffView = read('src/renderer/src/components/DiffView.tsx')
  assert.match(diffView, /return `block-\$\{fallback\}-\$\{first\.oldLine \?\? 'x'\}-\$\{first\.newLine \?\? 'x'\}`/)
  assert.match(diffView, /gutter\(row\.oldLine, row\.newLine === null \? stops : null\)/)

  const inspector = read('src/renderer/src/components/InspectorPanel.tsx')
  assert.match(inspector, /<DiffView\s+key=\{selectedChange\.path\}/)

  const globalCss = read('src/renderer/src/styles/global.css')
  // A diff fits its column: the block no longer sizes to its widest line (its
  // horizontal scrollbar used to sit at the bottom of the whole file), and the
  // code column wraps so no line is hidden behind a sideways scroll.
  assert.match(globalCss, /\.diff__row \{\s*display: flex;\s*white-space: pre;\s*min-width: 0;/)
  assert.match(
    globalCss,
    /\.diff__code \{\s*flex: 1 1 auto;\s*min-width: 0;[\s\S]{0,80}?white-space: pre-wrap;[\s\S]{0,40}?word-break: break-word;/
  )
  assert.doesNotMatch(
    globalCss,
    /\.diff__block \{\s*width: max-content;/,
    'the diff block sizes to its widest line again'
  )
  assert.match(globalCss, /\.diff__gutter \{[\s\S]{0,120}?min-width: calc\(4\.5ch \+ var\(--sp-3\)\);/)
  assert.match(globalCss, /\.snippet \.line::before \{[\s\S]{0,200}?width: 4\.2em;/)

  const viewerCss = read('src/renderer/src/styles/file-viewer.css')
  assert.match(viewerCss, /\.viewer\[data-wrap='true'\] \.viewer__code \.line \{[\s\S]{0,160}?padding-left: 5\.2em;/)
})

test('#79-8: a tool card\'s code wraps, and the gutter never covers the code', () => {
  const snippet = read('src/renderer/src/components/CodeSnippet.tsx')
  assert.match(snippet, /wrap\?: boolean/)
  assert.match(snippet, /snippet--wrap/)
  // The newline sits between the lines and not inside one, so a wrapped
  // block can lay the lines out as rows.
  assert.match(snippet, /<span className="line">\{text\}<\/span>/)

  const panel = read('src/renderer/src/components/conversation/ToolResultPanel.tsx')
  assert.match(panel, /<CodeSnippet[\s\S]{0,80}?code=\{shellCommand\}[\s\S]{0,160}?wrap/)
  assert.match(panel, /<CodeSnippet code=\{visibleResult\} language=\{language\} wrap startLine=\{readStartLine\} \/>/)

  const inspector = read('src/renderer/src/components/InspectorPanel.tsx')
  assert.match(
    inspector,
    /<CodeSnippet code=\{selectedContent\} language=\{languageOf\(selectedName\)\} wrap \/>/
  )

  // The file viewer keeps its own wrap toggle: it is a wide surface, and
  // there the line keeps its shape.
  const viewer = read('src/renderer/src/components/FileViewer.tsx')
  assert.match(
    viewer,
    /<CodeSnippet\s+code=\{content\.content\}[\s\S]{0,200}?revealLine=\{revealThrough\}\s*\/>/
  )

  const globalCss = read('src/renderer/src/styles/global.css')
  assert.match(globalCss, /\.snippet--wrap \.line \{[\s\S]{0,240}?padding-left: 5\.2em;/)
  assert.match(globalCss, /\.snippet--wrap \.line \{[\s\S]{0,240}?white-space: pre-wrap;/)
  assert.match(globalCss, /\.snippet--wrap \.line::before \{[\s\S]{0,120}?position: absolute;/)
  assert.match(globalCss, /\.snippet--wrap pre\.shiki code,[\s\S]{0,320}?white-space: normal;/)
})

test('log tails preserve empty lines and reject stale counts on short output', () => {
  assert.deepEqual(sliceLogTail('\n\n', 2, 1000), { text: '\n\n', startLine: 1 })
  assert.deepEqual(sliceLogTail('\n\n\n', 2, 3), { text: '\n\n', startLine: 2 })
  assert.deepEqual(sliceLogTail('\n中文\r\nend', 2, 3), { text: '中文\r\nend', startLine: 2 })
})

test('#79-7: LogOutput tail slicing, ToolResultPanel single truncation & question guard, and CopyButton hygiene', () => {
  const log = Array.from({ length: 500 }, (_, i) => `line-${i + 1}`).join('\n') + '\n'
  const tail = sliceLogTail(log, 200, 500)
  assert.equal(tail.startLine, 301)
  assert.ok(tail.text.startsWith('line-301\n'))
  assert.ok(tail.text.endsWith('line-500\n'))

  const noTrailing = 'a\nb\nc\nd'
  assert.deepEqual(sliceLogTail(noTrailing, 2, 4), { text: 'c\nd', startLine: 3 })

  const logOutput = read('src/renderer/src/components/conversation/LogOutput.tsx')
  assert.match(logOutput, /t\('Show end'\)/)
  assert.match(logOutput, /t\('Show first lines'\)/)

  const resultPanel = read('src/renderer/src/components/conversation/ToolResultPanel.tsx')
  assert.match(resultPanel, /bypassCharTruncate/)
  assert.match(resultPanel, /<button type="button" className="tool__more"/)
  assert.match(resultPanel, /&& !imagePrompt && !question/)

  const copyBtn = read('src/renderer/src/components/conversation/CopyButton.tsx')
  assert.match(copyBtn, /type="button"/)
  assert.match(copyBtn, /timerRef/)
  assert.match(copyBtn, /const tip = copied \? t\('Copied'\) : t\(label\)/)
  assert.match(copyBtn, /aria-label=\{tip\}/)

  const globalCss = read('src/renderer/src/styles/global.css')
  assert.match(globalCss, /\.tool\[data-status='error'\] > \.tool__body:not\(\.tool__body--group\) \{\s*max-height: min\(360px, 45vh\);/)
})

test('#79-9: ErrorBoundary resets on resetKey, translates scope template, exposes details, and offers Copy error', () => {
  const boundary = read('src/renderer/src/components/ErrorBoundary.tsx')
  assert.match(boundary, /resetKey\?: string \| number/)
  assert.match(boundary, /prevProps\.resetKey !== this\.props\.resetKey/)
  assert.match(boundary, /t\('Failed to render \{scope\}'\)\.replace\('\{scope\}', scope\)/)
  assert.match(boundary, /title=\{error\.message \|\| String\(error\)\}/)
  assert.match(boundary, /t\('Copy error'\)/)

  const toolPanel = read('src/renderer/src/components/ToolPanel.tsx')
  assert.match(toolPanel, /<ErrorBoundary scope="tool panel" resetKey=\{activeTab\?\.id \?\? 'none'\}>/)

  const markdown = read('src/renderer/src/components/Markdown.tsx')
  assert.match(markdown, /<ErrorBoundary inline scope="Mermaid diagram" resetKey=\{text\}>/)
  assert.match(markdown, /<ErrorBoundary inline scope="Markdown" resetKey=\{children\}>/)
})

test('#79-10 & #78-4: GoalBar toasts edit failure without modals & GoalCompleteRow carries no control; ContextRing uses narrow selector & dialog a11y; ContextPanel unifies M rounding', () => {
  assert.equal(formatContextTokens(1_500_000), '1.5M')
  assert.equal(formatContextTokens(1_000_000), '1M')
  assert.equal(formatBreakdownTokens(1_500_000), '~1.5M')
  assert.equal(formatBreakdownTokens(1_000_000), '~1M')

  const goalBar = read('src/renderer/src/components/GoalBar.tsx')
  assert.doesNotMatch(goalBar, /<ConfirmDialog/, 'GoalBar must open nothing on delete')
  assert.match(goalBar, /showToast\(t\('Could not update that goal'\), 'error'\)/)

  // A finished goal is the conversation's closing statement, not a header to
  // dismiss: the row projects the status and offers nothing to press.
  const goalDone = read('src/renderer/src/components/conversation/GoalCompleteRow.tsx')
  assert.doesNotMatch(goalDone, /goal-done__clear|runTaskCommand\(/, 'the completed row must carry no control')

  const contextRing = read('src/renderer/src/components/ContextRing.tsx')
  assert.doesNotMatch(contextRing, /useSessionViewSlice\(/, 'ContextRing must not subscribe to live state.items via useSessionViewSlice')
  assert.match(contextRing, /useShallow\(/)
  assert.match(contextRing, /focusPanel/)
  assert.match(contextRing, /aria-haspopup="dialog"/)

  const contextPanel = read('src/renderer/src/components/ContextPanel.tsx')
  assert.match(contextPanel, /className="ctx" role="dialog" aria-label=\{t\('Context window'\)\} tabIndex=\{-1\}/)
})

test('#80-1..5: --accent-text token, split diff fit, overlay dialog focus, translucent light borders, GitHub Shiki themes, and MCP badge', async () => {
  const tokensCss = read('src/renderer/src/styles/tokens.css')
  assert.ok((tokensCss.match(/--accent-text:\s*var\(--accent\);/g) ?? []).length >= 2)
  assert.match(tokensCss, /--border-subtle:\s*rgba\(15, 23, 42, 0\.07\);/)
  assert.match(tokensCss, /--border-default:\s*rgba\(15, 23, 42, 0\.12\);/)
  assert.match(tokensCss, /--border-strong:\s*rgba\(15, 23, 42, 0\.19\);/)

  const globalCss = read('src/renderer/src/styles/global.css')
  assert.match(globalCss, /\.md a \{\s*color: inherit;/)
  assert.match(globalCss, /\.md a:hover,\s*\.md a:focus-visible,\s*\.md a:active \{\s*color: var\(--accent-text\);/)
  assert.match(globalCss, /\.md-file-link \{[\s\S]{0,160}?color: var\(--accent-text\);/)
  // Both modes fit the pane: the split halves share the width and each side's
  // code wraps, so neither mode hides a line behind the diff's bottom edge.
  assert.match(globalCss, /\.diff__split \{\s*display: grid;\s*grid-template-columns: minmax\(0, 1fr\) minmax\(0, 1fr\);/)
  assert.match(
    globalCss,
    /\.diff__side \.diff__code \{[\s\S]{0,140}?padding: 0 var\(--sp-2\);[\s\S]{0,60}?white-space: pre-wrap;[\s\S]{0,60}?word-break: break-word;/
  )
  // The changed-files column sits beside the diff at every panel width: it
  // used to stack under it below 560px, which put the list out of sight below
  // the fold. A narrow panel shrinks the column instead.
  assert.match(
    globalCss,
    /\.change-workspace__files \{[\s\S]{0,300}?border-left: 1px solid var\(--border-subtle\);/
  )
  assert.doesNotMatch(
    globalCss,
    /@container tool-panel \(max-width: 560px\)/,
    'the changed-files column was stacked under the diff again'
  )
  // The column also folds away from the bar, and the same control brings it
  // back: the diff gets the whole page without losing the door to the list.
  const reviewView = read('src/renderer/src/components/ReviewView.tsx')
  assert.match(
    reviewView,
    /aria-label=\{t\(filesOpen \? 'Hide file tree' : 'Show file tree'\)\}/,
    'the review bar has no fold control for the changed-files column'
  )
  assert.match(
    reviewView,
    /data-files=\{filesOpen \? 'open' : 'closed'\}/,
    'the review page does not carry the folded column state'
  )
  assert.match(
    globalCss,
    /\.change-workspace\[data-files='closed'\] \.change-workspace__files \{\s*display: none;/,
    'a folded changed-files column is still painted'
  )
  assert.match(globalCss, /\.tool-panel__resizer:focus-visible::after \{\s*background: var\(--accent\);/)
  assert.match(globalCss, /\.tool-panel__resizer:focus-visible \{\s*outline: none;/)
  assert.match(globalCss, /\.tool-panel--overlay:focus:not\(:focus-visible\) \{\s*outline: none;/)

  const controlsCss = read('src/renderer/src/styles/base/controls.css')
  assert.match(controlsCss, /\.icon-btn\[data-active='true'\] \{[\s\S]{0,80}?color: var\(--accent-text\);/)
  assert.match(controlsCss, /\.pill\[data-active='true'\] \{[\s\S]{0,80}?color: var\(--accent-text\);/)
  assert.match(controlsCss, /\.btn--primary \{\s*background: var\(--accent\);/)

  const streamCss = read('src/renderer/src/styles/conversation-stream.css')
  assert.match(streamCss, /\.run-status__jump \{[\s\S]{0,180}?color: var\(--accent-text\);/)

  const providersCss = read('src/renderer/src/styles/providers.css')
  assert.doesNotMatch(providersCss, /\.provider-models__default-badge\b/, 'the models page must not paint a Default tag')

  const sessionSearchCss = read('src/renderer/src/styles/session-search.css')
  assert.match(sessionSearchCss, /\.session-search__snippet mark \{[\s\S]{0,120}?color: var\(--accent-text\);/)

  const textSearchCss = read('src/renderer/src/styles/text-search.css')
  assert.match(textSearchCss, /\.text-search__preview mark \{[\s\S]{0,120}?color: var\(--accent-text\);/)

  const toolPanel = read('src/renderer/src/components/ToolPanel.tsx')
  assert.match(toolPanel, /initialFocus:\s*'dialog'/)

  const mcpCss = read('src/renderer/src/styles/mcp.css')
  assert.match(mcpCss, /\.mcp__file-badge \{[\s\S]{0,160}?color: var\(--text-secondary\);/)

  const highlightSrc = read('src/renderer/src/lib/highlight.ts')
  assert.match(highlightSrc, /@shikijs\/themes\/github-dark-default/)
  assert.match(highlightSrc, /@shikijs\/themes\/github-light-default/)

  // Live Shiki smoke check with both bundled GitHub themes.
  const [darkHtml, lightHtml] = await Promise.all([
    highlightCode('const answer = "ok"\n', 'ts', true),
    highlightCode('const answer = "ok"\n', 'ts', false)
  ])
  assert.match(darkHtml, /github-dark-default/)
  assert.match(lightHtml, /github-light-default/)
})
