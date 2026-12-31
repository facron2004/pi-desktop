import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { contrastRatio, type RgbaColor } from '../src/renderer/src/lib/accent-ink'
import { THEME_PRESETS } from '../src/shared/theme-presets'

const read = (rel: string): string => readFileSync(path.resolve(process.cwd(), rel), 'utf8')

function parseHex(hex: string): RgbaColor {
  const clean = hex.trim()
  assert.match(clean, /^#[0-9a-f]{6}$/i, `expected 6-digit hex color, got ${hex}`)
  return {
    r: Number.parseInt(clean.slice(1, 3), 16),
    g: Number.parseInt(clean.slice(3, 5), 16),
    b: Number.parseInt(clean.slice(5, 7), 16),
    a: 1
  }
}

function parseCssColor(value: string): RgbaColor {
  const trimmed = value.trim()
  if (trimmed.startsWith('#')) return parseHex(trimmed)
  const match = /^rgba?\(([^)]+)\)$/i.exec(trimmed)
  assert.ok(match, `unsupported CSS color literal: ${value}`)
  const parts = match[1].split(',').map((part) => Number.parseFloat(part.trim()))
  assert.ok(parts.length >= 3 && parts.every((n) => Number.isFinite(n)), `invalid rgba parts: ${value}`)
  return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 }
}

function compositeOver(fg: RgbaColor, bg: RgbaColor): RgbaColor {
  return {
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1
  }
}

function extractBlock(css: string, selector: string): string {
  const idx = css.indexOf(selector)
  assert.ok(idx >= 0, `selector not found: ${selector}`)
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
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    map.set(match[1], match[2].trim())
  }
  return map
}

function resolveTokenColor(tokens: Map<string, string>, name: string): RgbaColor {
  const value = tokens.get(name)
  assert.ok(value, `missing token ${name}`)
  return parseCssColor(value)
}

function listCssFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) listCssFiles(full, acc)
    else if (entry.endsWith('.css')) acc.push(full)
  }
  return acc
}

test('Light and Dark status, diff, badge, and Review tokens meet WCAG AA (>= 4.5:1)', () => {
  const tokensCss = read('src/renderer/src/styles/tokens.css')
  const darkTokens = readTokens(extractBlock(tokensCss, ':root {'))
  const lightTokens = new Map<string, string>([
    ...darkTokens,
    ...readTokens(extractBlock(tokensCss, ":root[data-theme='light'] {"))
  ])

  const assertAA = (label: string, fg: RgbaColor, bg: RgbaColor) => {
    const blended = fg.a < 1 ? compositeOver(fg, bg) : fg
    const ratio = contrastRatio(blended, bg)
    assert.ok(ratio >= 4.5, `${label} contrast ${ratio.toFixed(2)}:1 is below 4.5:1`)
  }

  // Light Mode surfaces
  const lCanvas = resolveTokenColor(lightTokens, '--surface-canvas')
  const lChrome = resolveTokenColor(lightTokens, '--surface-chrome')
  const lActive = resolveTokenColor(lightTokens, '--bg-active')
  const lSuccess = resolveTokenColor(lightTokens, '--status-success')
  const lSuccessSoft = resolveTokenColor(lightTokens, '--status-success-soft')
  const lDanger = resolveTokenColor(lightTokens, '--status-danger')
  const lDangerSoft = resolveTokenColor(lightTokens, '--status-danger-soft')
  const lDangerInk = resolveTokenColor(lightTokens, '--status-danger-ink')
  const lWarning = resolveTokenColor(lightTokens, '--status-warning')
  const lWarningSoft = resolveTokenColor(lightTokens, '--status-warning-soft')
  const lDiffAddBg = resolveTokenColor(lightTokens, '--diff-add-bg')
  const lDiffAddText = resolveTokenColor(lightTokens, '--diff-add-text')
  const lDiffDelBg = resolveTokenColor(lightTokens, '--diff-del-bg')
  const lDiffDelText = resolveTokenColor(lightTokens, '--diff-del-text')
  const lTextSecondary = resolveTokenColor(lightTokens, '--text-secondary')
  const lAccentHover = resolveTokenColor(lightTokens, '--accent-hover')

  assertAA('light --status-success on canvas', lSuccess, lCanvas)
  assertAA('light --status-success on chrome', lSuccess, lChrome)
  assertAA('light --status-success on bg-active', lSuccess, lActive)
  assertAA('light --status-success on success-soft/canvas', lSuccess, compositeOver(lSuccessSoft, lCanvas))
  assertAA('light --status-success on success-soft/chrome', lSuccess, compositeOver(lSuccessSoft, lChrome))
  assertAA('light --diff-add-text on --diff-add-bg', lDiffAddText, lDiffAddBg)
  assertAA('light --diff-add-text on 9% green row over canvas', lDiffAddText, compositeOver({ ...lSuccess, a: 0.09 }, lCanvas))

  assertAA('light --status-danger on canvas', lDanger, lCanvas)
  assertAA('light --status-danger on chrome', lDanger, lChrome)
  assertAA('light --status-danger on bg-active', lDanger, lActive)
  assertAA('light --status-danger on danger-soft/canvas', lDanger, compositeOver(lDangerSoft, lCanvas))
  assertAA('light --status-danger on danger-soft/chrome', lDanger, compositeOver(lDangerSoft, lChrome))
  assertAA('light --status-danger on legacy #fce9e9', lDanger, parseHex('#fce9e9'))
  assertAA('light --status-danger-ink on --status-danger', lDangerInk, lDanger)
  assertAA('light --diff-del-text on --diff-del-bg', lDiffDelText, lDiffDelBg)
  assertAA('light --diff-del-text on 9% red row over canvas', lDiffDelText, compositeOver({ ...lDanger, a: 0.09 }, lCanvas))

  assertAA('light --status-warning on canvas', lWarning, lCanvas)
  assertAA('light --status-warning on chrome', lWarning, lChrome)
  assertAA('light --status-warning on bg-active', lWarning, lActive)
  assertAA('light --status-warning (amber badge) on warning-soft/canvas', lWarning, compositeOver(lWarningSoft, lCanvas))
  assertAA('light --status-warning (amber badge) on warning-soft/chrome', lWarning, compositeOver(lWarningSoft, lChrome))

  assertAA('light --text-secondary (settings desc) on canvas', lTextSecondary, lCanvas)
  assertAA('light --text-secondary (settings desc) on chrome', lTextSecondary, lChrome)
  assertAA('light --text-secondary (review Modified badge) on bg-active', lTextSecondary, lActive)
  assertAA('light --accent-hover (review Renamed badge) on bg-active', lAccentHover, lActive)

  // Dark Mode surfaces
  const dCanvas = resolveTokenColor(darkTokens, '--surface-canvas')
  const dRaised = resolveTokenColor(darkTokens, '--surface-raised')
  const dActive = resolveTokenColor(darkTokens, '--bg-active')
  const dSuccess = resolveTokenColor(darkTokens, '--status-success')
  const dSuccessSoft = resolveTokenColor(darkTokens, '--status-success-soft')
  const dDanger = resolveTokenColor(darkTokens, '--status-danger')
  const dDangerSoft = resolveTokenColor(darkTokens, '--status-danger-soft')
  const dDangerInk = resolveTokenColor(darkTokens, '--status-danger-ink')
  const dWarning = resolveTokenColor(darkTokens, '--status-warning')
  const dWarningSoft = resolveTokenColor(darkTokens, '--status-warning-soft')
  const dDiffAddBg = resolveTokenColor(darkTokens, '--diff-add-bg')
  const dDiffAddText = resolveTokenColor(darkTokens, '--diff-add-text')
  const dDiffDelBg = resolveTokenColor(darkTokens, '--diff-del-bg')
  const dDiffDelText = resolveTokenColor(darkTokens, '--diff-del-text')
  const dTextSecondary = resolveTokenColor(darkTokens, '--text-secondary')
  const dAccentHover = resolveTokenColor(darkTokens, '--accent-hover')

  assertAA('dark --text-secondary (review Modified badge) on bg-active', dTextSecondary, dActive)
  assertAA('dark --text-secondary (settings desc) on canvas', dTextSecondary, dCanvas)
  assertAA('dark --text-secondary (settings desc) on raised', dTextSecondary, dRaised)
  assertAA('dark --status-success on bg-active', dSuccess, dActive)
  assertAA('dark --status-success on success-soft/canvas', dSuccess, compositeOver(dSuccessSoft, dCanvas))
  assertAA('dark --status-danger on bg-active', dDanger, dActive)
  assertAA('dark --status-danger on danger-soft/canvas', dDanger, compositeOver(dDangerSoft, dCanvas))
  assertAA('dark --status-danger-ink on --status-danger', dDangerInk, dDanger)
  assertAA('dark --status-warning on warning-soft/canvas', dWarning, compositeOver(dWarningSoft, dCanvas))
  assertAA('dark --accent-hover (review Renamed badge) on bg-active', dAccentHover, dActive)
  assertAA('dark --diff-add-text on --diff-add-bg', dDiffAddText, dDiffAddBg)
  assertAA('dark --diff-add-text on 9% green row over canvas', dDiffAddText, compositeOver({ ...dSuccess, a: 0.09 }, dCanvas))
  assertAA('dark --diff-del-text on --diff-del-bg', dDiffDelText, dDiffDelBg)
  assertAA('dark --diff-del-text on 9% red row over canvas', dDiffDelText, compositeOver({ ...dDanger, a: 0.09 }, dCanvas))
})

test('settings descriptions keep full opacity and diff/review styles reference AA tokens', () => {
  const appearanceCss = read('src/renderer/src/styles/appearance.css')
  const descBlock = extractBlock(appearanceCss, '.settings-item-row__desc {')
  assert.doesNotMatch(descBlock, /opacity\s*:/, '.settings-item-row__desc must not attenuate --text-muted with opacity')

  const globalCss = read('src/renderer/src/styles/global.css')
  assert.match(globalCss, /\.diff__row\[data-kind='add'\] \.diff__code \{\s*color: var\(--diff-add-text\);/)
  assert.match(globalCss, /\.diff__side\[data-kind='add'\] \.diff__code \{\s*color: var\(--diff-add-text\);/)
  assert.match(globalCss, /\.diff__row\[data-kind='del'\] \.diff__code \{\s*color: var\(--diff-del-text\);/)
  assert.match(globalCss, /\.diff__side\[data-kind='del'\] \.diff__code \{\s*color: var\(--diff-del-text\);/)

  const reviewStatusBlock = extractBlock(globalCss, '.review-file__status {')
  assert.match(reviewStatusBlock, /color:\s*var\(--text-secondary\);/)
  assert.doesNotMatch(reviewStatusBlock, /color:\s*var\(--text-tertiary\);/)
  assert.match(globalCss, /\.review-file__status\[data-kind='rename'\] \{\s*color: var\(--accent-hover\);/)
})

test('applyAppearance respects high-contrast tone over customFg and keeps derived preset tiers >= 4.5:1', async () => {
  const props = new Map<string, string>()
  const dataset: Record<string, string | undefined> = {}
  const fakeRoot = {
    dataset,
    style: {
      setProperty: (key: string, val: string) => props.set(key, val),
      removeProperty: (key: string) => {
        props.delete(key)
        return ''
      }
    }
  }
  const prevWindow = (globalThis as Record<string, unknown>).window
  const prevDocument = (globalThis as Record<string, unknown>).document
  try {
    ;(globalThis as Record<string, unknown>).document = {
      documentElement: fakeRoot,
      addEventListener: () => {},
      removeEventListener: () => {},
      visibilityState: 'visible'
    }
    ;(globalThis as Record<string, unknown>).window = {
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      addEventListener: () => {},
      removeEventListener: () => {},
      pi: { app: { setTheme: async () => {} } }
    }
    const { applyAppearance } = await import('../src/renderer/src/store/useAppStore')

    // High-contrast tone must clear inline --text-* overrides even when customFg is set.
    applyAppearance({
      theme: 'light',
      themeTone: 'contrast',
      customBg: '#FFFFFF',
      customFg: '#242424',
      fontScale: 1
    } as never)
    assert.equal(dataset.tone, 'contrast')
    for (const token of ['--text-primary', '--text', '--text-secondary', '--text-tertiary', '--text-muted', '--text-faint']) {
      assert.equal(props.has(token), false, `high-contrast tone must not leave inline ${token}`)
    }

    // Normal contrast with customFg restores derived tiers and clears >= 4.5:1 on every preset.
    for (const mode of ['light', 'dark'] as const) {
      applyAppearance({
        theme: mode,
        themeTone: 'neutral',
        customFg: mode === 'light' ? '#242424' : '#F2F4F8',
        fontScale: 1
      } as never)
      assert.equal(dataset.tone, undefined)
      for (const token of ['--text-secondary', '--text-muted', '--text-tertiary', '--text-faint']) {
        const value = props.get(token) ?? ''
        const pctMatch = /(\d+)%/.exec(value)
        assert.ok(pctMatch, `${mode} ${token} should use a percentage color-mix, got "${value}"`)
        const alpha = Number.parseInt(pctMatch[1], 10) / 100
        for (const preset of THEME_PRESETS) {
          const palette = preset[mode]
          const fg = { ...parseHex(palette.fg), a: alpha }
          const bg = parseHex(palette.bg)
          const ratio = contrastRatio(compositeOver(fg, bg), bg)
          assert.ok(
            ratio >= 4.5,
            `${preset.id} ${mode} ${token} (${pctMatch[1]}%) contrast ${ratio.toFixed(2)}:1 is below 4.5:1`
          )
        }
      }
    }
  } finally {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window
    else (globalThis as Record<string, unknown>).window = prevWindow
    if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document
    else (globalThis as Record<string, unknown>).document = prevDocument
  }
})

test('narrow composer keeps model-chip readable without clipping Send', () => {
  const globalCss = read('src/renderer/src/styles/global.css')
  const narrowBlock = extractBlock(globalCss, '@container conversation (max-width: 520px) {')
  assert.doesNotMatch(narrowBlock, /max-width:\s*8ch/, 'narrow breakpoint must not hard-cap model chip to 8ch')
  assert.match(narrowBlock, /\.model-chip__name\s*\{[\s\S]*?max-width:\s*22ch;/)
  assert.match(globalCss, /\.model-chip > svg,\s*\.model-chip \.pill__caret\s*\{[\s\S]*?flex-shrink:\s*0;/)
  assert.match(globalCss, /\.composer__bar > \.popover-wrap:has\(\.model-chip\)\s*\{\s*flex:\s*0 2 auto;\s*\}/)
  assert.match(globalCss, /\.btn\.composer__send\s*\{[\s\S]*?flex:\s*0 0 auto;/)
})

test('FileChangeSummary header wraps cleanly via CSS without crushing titles', () => {
  const streamCss = read('src/renderer/src/styles/conversation-stream.css')
  const headBlock = extractBlock(streamCss, '.file-changes__head {')
  assert.match(headBlock, /flex-wrap:\s*wrap;/)

  const titlesBlock = extractBlock(streamCss, '.file-changes__titles {')
  assert.match(titlesBlock, /flex:\s*1 1 140px;/)
  assert.match(titlesBlock, /min-width:\s*min\(140px,\s*calc\(100% - 44px\)\);/)

  const actionsBlock = extractBlock(streamCss, '.file-changes__actions {')
  assert.match(actionsBlock, /flex-wrap:\s*wrap;/)
  assert.match(actionsBlock, /margin-left:\s*auto;/)

  assert.doesNotMatch(streamCss, /\.file-changes__sublink/)
  assert.match(extractBlock(streamCss, '.file-changes__stats {'), /font-variant-numeric:\s*tabular-nums;/)
  assert.match(extractBlock(streamCss, '.file-changes__undo {'), /white-space:\s*nowrap;/)
  assert.match(extractBlock(streamCss, '.file-changes__review {'), /white-space:\s*nowrap;/)
})

test('assistant Markdown follows the Codex reading rhythm, ruled tables and chip-like inline code', () => {
  const streamCss = read('src/renderer/src/styles/conversation-stream.css')
  const tokensCss = read('src/renderer/src/styles/tokens.css')
  const nestedList = extractBlock(streamCss, '.assistant__text .md li > ul,')
  assert.match(nestedList, /margin:\s*var\(--sp-1\) 0 var\(--sp-2\);/)
  assert.match(extractBlock(streamCss, '.assistant__text .md li > :last-child {'), /margin-bottom:\s*0;/)

  // Codex sets the reply's line box at 1.5× its size and opens a full em
  // between blocks: tight lines inside a paragraph, air between them.
  assert.match(tokensCss, /--leading-chat:\s*calc\(21px \* var\(--font-scale, 1\)\);/)
  assert.match(extractBlock(streamCss, '.assistant__text .md > p {'), /margin:\s*0 0 1em;/)
  const lists = extractBlock(streamCss, '.assistant__text .md ul,')
  assert.match(lists, /margin:\s*0 0 0\.5em;/)
  assert.match(lists, /padding-left:\s*1\.5em;/)
  assert.match(extractBlock(streamCss, '.assistant__text .md li {'), /margin:\s*0;/)

  // A reply table is ruled rows on the canvas, not a framed card: no outer
  // box, no header fill, no vertical grid — one strong rule under the header
  // and one hairline under each row, and the author's alignment kept.
  const table = extractBlock(streamCss, '.assistant__text .md table {')
  assert.match(table, /border:\s*0;/)
  assert.match(table, /border-radius:\s*0;/)
  assert.match(table, /border-collapse:\s*separate;/)
  assert.match(table, /overflow-x:\s*auto;/)

  // A table sizes to its data. `width: 100%` stretched a two-line table across
  // the column and starved its short column down to one character per line.
  const globalCss = read('src/renderer/src/styles/global.css')
  const mdTable = extractBlock(globalCss, '.md table {')
  assert.match(mdTable, /width:\s*max-content;/)
  assert.match(mdTable, /max-width:\s*100%;/)
  assert.doesNotMatch(
    mdTable,
    /(^|\n)\s*width:\s*100%/,
    'a table must not stretch to the reading column'
  )
  assert.doesNotMatch(
    globalCss,
    /\.md th:first-child,\s*\.md td:first-child \{\s*white-space:\s*nowrap;/,
    'a prose first column must wrap like any other cell'
  )
  // The standalone `.md td` rule (the group selector above it only carries the
  // border and padding), so a long identifier wraps instead of starving the
  // column beside it.
  assert.match(extractBlock(globalCss, '.md td {\n  line-height'), /overflow-wrap:\s*break-word;/)

  const cells = extractBlock(streamCss, '.assistant__text .md th,')
  assert.match(cells, /padding:\s*var\(--sp-3\) var\(--sp-5\) var\(--sp-3\) 0;/)
  assert.match(cells, /border:\s*0;/)
  assert.match(cells, /border-bottom:\s*1px solid var\(--border-subtle\);/)
  assert.doesNotMatch(cells, /border-right/, 'a ruled table has no vertical grid')
  assert.match(extractBlock(streamCss, '.assistant__text .md th {'), /border-bottom:\s*1px solid var\(--border-default\);/)
  const aligned = extractBlock(streamCss, ".assistant__text .md th[align='right'],")
  assert.match(aligned, /text-align:\s*right;/)
  assert.match(
    extractBlock(streamCss, '.assistant__text .md tbody tr:last-child td {'),
    /border-bottom:\s*0;/
  )

  const inlineCode = extractBlock(streamCss, '.assistant__text .md :not(pre) > code {')
  assert.match(inlineCode, /padding:\s*1px var\(--sp-2\);/)
  assert.match(inlineCode, /border:\s*0;/)
  assert.match(inlineCode, /background:\s*var\(--surface-sunken\);/)

  const quote = extractBlock(streamCss, '.assistant__text .md blockquote {')
  assert.match(quote, /padding:\s*var\(--sp-1\) 0 var\(--sp-1\) 1\.5em;/)
  assert.match(quote, /color:\s*inherit;/)
})

test('a heavy block opens with its own beat, and a disclosure arrives instead of jumping', () => {
  const streamCss = read('src/renderer/src/styles/conversation-stream.css')

  // A table and a fenced block used to open with exactly the gap a paragraph
  // closes with (14px each), so a reader could not tell a table from the next
  // sentence. Each now opens wider than a paragraph closes, and the paragraph
  // above it yields its own closing margin so the pair does not stack into a
  // hole twice the size of the document's rhythm.
  const table = extractBlock(streamCss, '.assistant__text .md table {')
  assert.match(table, /margin-top:\s*1\.5em;/, 'a table opens with its own beat')
  assert.match(table, /margin-bottom:\s*1em;/, 'the gap after a table is unchanged')

  const fence = extractBlock(streamCss, '.assistant__text .md .code-block,')
  assert.match(fence, /margin-top:\s*1\.5em;/, 'a fenced block opens with its own beat')
  assert.match(fence, /margin-bottom:\s*1\.25em;/, 'the gap after a fenced block is unchanged')

  const yields = extractBlock(streamCss, '.assistant__text .md > p:has(+ table),')
  assert.match(yields, /margin-bottom:\s*0;/, 'a sentence above a heavy block yields its own gap')
  // Only a paragraph yields. A list or a quote above a table keeps its own
  // gap, or the table would read as part of the list it does not belong to.
  assert.doesNotMatch(streamCss, /\.md (?:ul|ol|blockquote):has\(\+ table\)/)

  // The answer that follows a stretch of work opened at 6px — smaller than the
  // gap between two paragraphs — so the prose read as if it had grown out of
  // the tool row rather than been written after it.
  const afterWork = extractBlock(
    streamCss,
    ".assistant__body > .process + .assistant__text:not([data-commentary='true']),"
  )
  assert.match(afterWork, /margin-top:\s*var\(--sp-5\);/, 'the answer opens at the document rhythm')

  // A disclosure mounts its body, so the opening is a mount and not a state
  // change: the body arrives rather than grows. The entrance is opacity and a
  // short rise only — animating the height would fight the mount, and a
  // reader's scroll position must not move because a row opened.
  assert.match(streamCss, /@keyframes disclosure-open \{/)
  const entrance = extractBlock(streamCss, '.process__body,\n.thinking__body,\n.tool__body {')
  assert.match(entrance, /animation:\s*disclosure-open var\(--dur-base\) var\(--ease\);/)
  assert.doesNotMatch(entrance, /height|max-height/, 'the entrance must not animate height')

  // Turning the entrance off must never leave the body invisible: the end
  // state is the resting one, not a paused first frame.
  assert.match(streamCss, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.process__body,\s*\.thinking__body,\s*\.tool__body,[\s\S]*?animation:\s*none;/, 'the platform preference turns the entrance off')
  assert.match(streamCss, /html\[data-reduce-motion='true'\] \.process__body,/, "the reader's own switch turns it off too")

  // A tool row answers the pointer with ink, and its glyph with 1px: the
  // transcript is a column the reader scrolls, and a row that shifts under the
  // cursor moves the thing being read.
  const glyph = extractBlock(streamCss, '.tool-link__icon {')
  assert.match(glyph, /transform var\(--dur-fast\) var\(--ease\)/)
  const nudge = extractBlock(streamCss, '.tool-link__toggle:hover .tool-link__icon {')
  assert.match(nudge, /transform:\s*translateX\(1px\);/)
  assert.doesNotMatch(
    streamCss,
    /\.tool-link__toggle:hover\s*\{[^}]*transform/,
    'a tool row must not move under the pointer'
  )
})


test('a folded turn keeps one verb-phrase caption instead of its tool rows', () => {
  const streamCss = read('src/renderer/src/styles/conversation-stream.css')
  const row = extractBlock(streamCss, '.turn-activity {')
  assert.match(row, /display:\s*inline-flex;/)
  assert.match(row, /align-self:\s*flex-start;/)
  assert.match(row, /min-height:\s*var\(--ctl-xs\);/)
  assert.match(row, /font-size:\s*var\(--text-small\);/)
  assert.match(row, /color:\s*var\(--text-tertiary\);/)
  assert.match(
    extractBlock(streamCss, ".turn-activity[data-status='error'] .turn-activity__icon {"),
    /color:\s*var\(--status-danger\);/
  )
  assert.match(
    extractBlock(streamCss, ".turn-activity[data-status='aborted'] .turn-activity__icon {"),
    /color:\s*var\(--status-warning\);/
  )
  assert.match(extractBlock(streamCss, '.turn-activity__failure {'), /color:\s*var\(--status-danger\);/)

  // The caption is not a second disclosure: the run summary still owns the
  // toggle, so this row is not a button and adds no Tab stop.
  const activity = read('src/renderer/src/components/conversation/TurnActivity.tsx')
  assert.match(activity, /activityHeadline\(tools, t\)/)
  assert.match(activity, /className="turn-activity"/)
  // A failed or never-run batch has no verb phrase; name its calls instead of
  // falling back to the group head's generic "Activity".
  assert.match(activity, /activity\.status === 'ok' \? activity\.label : activity\.summary \|\| activity\.label/)
  assert.doesNotMatch(activity, /<button/)
  assert.doesNotMatch(activity, /onToggle|aria-expanded/)

  // Only a folded turn with tool calls wears it; an open process already has
  // the real rows, and a live turn must not hide its progress behind a caption.
  // A generated picture is the answer rather than a process step (it is drawn
  // on the reading column), so the caption counts `processTools` only.
  const thread = read('src/renderer/src/components/Thread.tsx')
  assert.match(thread, /processTools\.length > 0 && !processVisible \? <TurnActivity tools=\{processTools\} \/> : null/)
  assert.match(thread, /turn\.tools\.filter\(\(tool\) => tool\.toolName !== 'generate_image'\)/)
})

test('the elapsed head sits under the reader messages and heads the answer', () => {
  const thread = read('src/renderer/src/components/Thread.tsx')
  const assistantSource = read('src/renderer/src/components/conversation/AssistantMessage.tsx')
  const streamCss = read('src/renderer/src/styles/conversation-stream.css')
  const globalCss = read('src/renderer/src/styles/global.css')
  // The head is a row of the answer, not a sibling of the prompt: the reader
  // reads their own words first — the prompt and every interjection that
  // arrived before the response — then how long the run took and what it did,
  // then the answer. The failure reason and the folded caption follow the
  // summary.
  const headStart = thread.indexOf('const turnHead = outcome ? (')
  assert.ok(headStart >= 0, 'the turn has no head')
  const headSource = thread.slice(headStart, thread.indexOf(') : null', headStart))
  assert.match(headSource, /<RunSummary/, 'the head lost the elapsed summary')
  assert.match(headSource, /failed \? failureDetails : null/, 'the head lost the failure reason')
  assert.match(headSource, /<TurnActivity tools=\{processTools\} \/>/, 'the head lost the folded caption')

  // The assistant body owns the row order: it emits the head after the room
  // its leading interjections take and before the agent's first visible row,
  // and a body that is only interjections still carries it.
  assert.match(thread, /head=\{turnHead\}/, 'the answer body never receives the run head')
  assert.match(assistantSource, /head\?: ReactNode/)
  assert.match(assistantSource, /let headEmitted = !head/)
  assert.match(assistantSource, /emitSteersBefore\(undefined\)[\s\S]{0,400}emitHead\(\)/)

  // The head keeps the assistant body's rhythm for the rows under the summary.
  const headRule = extractBlock(streamCss, '.turn__head {')
  assert.match(headRule, /display:\s*flex;/)
  assert.match(headRule, /flex-direction:\s*column;/)
  assert.match(headRule, /gap:\s*var\(--sp-2\);/)

  // The prompt's hover actions hang 24px below the bubble; the answer body
  // that carries the head keeps exactly that clearance, so the buttons cannot
  // cover the summary's duration or chevron at a narrow width.
  const clearance = extractBlock(globalCss, '.user-msg + .assistant:has(.turn__head) {')
  assert.match(clearance, /margin-top:\s*var\(--sp-5\);/)
})

test('an inline file reference wears the shared language badge and reads as a Codex link', () => {
  const globalCss = read('src/renderer/src/styles/global.css')
  const link = extractBlock(globalCss, '.md-file-link {')
  assert.match(link, /color:\s*var\(--accent-text\);/)
  // The label is prose, not a mono code mark: Codex renders a reference as
  // part of the sentence, with the tile carrying the only code face.
  assert.match(link, /font-family:\s*inherit;/)
  assert.match(link, /font-size:\s*inherit;/)
  assert.match(link, /align-items:\s*baseline;/)
  assert.match(extractBlock(globalCss, '.md-file-link__badge {'), /align-self:\s*center;/)
  const label = extractBlock(globalCss, '.md-file-link__label {')
  assert.match(label, /text-decoration:\s*underline;/)
  assert.match(label, /text-underline-offset:\s*2px;/)
  assert.match(label, /text-decoration-color:\s*color-mix\(in srgb, var\(--accent-text\) 70%, transparent\);/)
  assert.match(
    extractBlock(globalCss, '.md-file-link:is(:hover, :focus-visible, :active) .md-file-link__label {'),
    /text-decoration-color:\s*currentColor;/
  )

  // One file vocabulary: the reference uses the same `FileIcon` tile as the
  // tree, search and preview, and its tooltip keeps the whole reference.
  const markdown = read('src/renderer/src/components/Markdown.tsx')
  assert.match(markdown, /<FileIcon name=\{ref\.path\} size=\{14\} className="md-file-link__badge" \/>/)
  assert.match(markdown, /const label = ref\.line \? `\$\{fileName\} \(line \$\{ref\.line\}\)` : raw/)
  assert.match(markdown, /title=\{raw\}/)
  assert.doesNotMatch(markdown, /FileCode2/)
})

test('every file type wears a frameless language mark that reads on both themes', () => {
  const tones = [
    'ts', 'js', 'json', 'style', 'html', 'xml', 'vue', 'svelte', 'python', 'rust',
    'go', 'c', 'cpp', 'csharp', 'java', 'kotlin', 'swift', 'ruby', 'php', 'sql',
    'code', 'markdown', 'shell', 'image', 'plain'
  ]
  const tokens = read('src/renderer/src/styles/tokens.css')
  const dark = extractBlock(tokens, ':root {')
  const light = extractBlock(tokens, ":root[data-theme='light'] {")
  const readColor = (block: string, name: string): RgbaColor => {
    const match = new RegExp(`--${name}:\\s*(#[0-9a-f]{6});`, 'i').exec(block)
    assert.ok(match, `no ${name} colour for this theme`)
    return parseHex(match[1])
  }
  const darkChrome = readColor(dark, 'surface-chrome')
  const lightChrome = readColor(light, 'surface-chrome')

  for (const tone of tones) {
    if (tone === 'js' || tone === 'ts') continue
    // A frameless mark is painted straight on the tree chrome at 15px, so each
    // theme has to clear the 3:1 graphical floor on its own surface.
    const darkMark = readColor(dark, `file-${tone}`)
    const lightMark = readColor(light, `file-${tone}`)
    assert.ok(contrastRatio(darkMark, darkChrome) >= 3, `dark ${tone} mark falls below 3:1 on chrome`)
    assert.ok(contrastRatio(lightMark, lightChrome) >= 3, `light ${tone} mark falls below 3:1 on chrome`)
  }
  for (const block of [dark, light]) {
    for (const tone of ['js', 'ts', 'rust']) {
      const fill = readColor(block, `file-${tone}`)
      const ink = readColor(block, `file-${tone}-ink`)
      assert.ok(contrastRatio(fill, ink) >= 4.5, `${tone} glyph ink falls below 4.5:1 on its fill`)
    }
  }

  const icon = read('src/renderer/src/components/FileIcon.tsx')
  assert.match(icon, /const GLYPHS: Record<FileTone, ReactNode> = \{/)
  for (const tone of tones) {
    assert.match(icon, new RegExp(`\\n  ${tone}:`), `no glyph was drawn for ${tone}`)
  }
  assert.match(icon, /brandSquare\('JS'/)
  assert.match(icon, /brandSquare\('TS'/)
  assert.match(icon, /java:[\s\S]{0,800}M3\.4 5\.6h7\.2/)
  assert.match(icon, /python:[\s\S]{0,500}M63\.391/)
  assert.match(icon, /swift:[\s\S]{0,600}M85 96\.5/)
  assert.doesNotMatch(icon, /file-icon__tile/)

  const globalCss = read('src/renderer/src/styles/global.css')
  assert.match(extractBlock(globalCss, '.file-icon {'), /color:\s*var\(--file-ink\);/)
  assert.match(extractBlock(globalCss, '.file-icon__mark {'), /font-weight:\s*800;/)
  assert.doesNotMatch(globalCss, /\.file-icon__tile/)
  for (const tone of tones) {
    const expected = tone === 'js' || tone === 'ts' ? `--file-${tone}-ink` : `--file-${tone}`
    assert.ok(
      globalCss.includes(`.file-icon[data-tone='${tone}'] { --file-ink: var(${expected}); }`),
      `the ${tone} mark is not bound to its ink`
    )
  }
})

test('the reader\'s message is Codex\'s compact neutral bubble', () => {
  const tokens = read('src/renderer/src/styles/tokens.css')
  // Two themes, one neutral fixed gray each — never the accent wash.
  assert.match(tokens, /--bubble-surface: #f3f3f3;/)
  assert.match(tokens, /--bubble-surface: #414141;/)
  assert.match(tokens, /--bubble-radius: var\(--sp-5\);/)
  assert.match(tokens, /--leading-user: calc\(18px \* var\(--font-scale, 1\)\);/)

  const globalCss = read('src/renderer/src/styles/global.css')
  const bubble = extractBlock(globalCss, '.user-msg__bubble {')
  assert.match(bubble, /max-width: min\(456px, 100%\);/)
  assert.match(bubble, /border: 0;/)
  assert.match(bubble, /border-radius: var\(--bubble-radius\);/)
  assert.match(bubble, /background: var\(--bubble-surface\);/)
  assert.doesNotMatch(bubble, /--accent-soft/, 'the prompt must not borrow the accent surface')
  const text = extractBlock(globalCss, '.user-msg__bubble .md {')
  assert.match(text, /line-height: var\(--leading-user\);/)

  // A very long prompt keeps a fixed height. The body clamps to a line count —
  // a font-scale preset keeps the same number of visible lines — the cut fades
  // into the bubble's floor, and one quiet control gives the prompt back. The
  // expansion is a view preference (`view-state.ts`), so a remount keeps it.
  const body = extractBlock(globalCss, '.user-msg__body {')
  assert.match(body, /position: relative;/)
  const folded = extractBlock(globalCss, ".user-msg__body:not([data-open='true']) {")
  assert.match(folded, /max-height: calc\(var\(--leading-user\) \* var\(--user-msg-fold-lines, 16\)\);/)
  assert.match(folded, /overflow: hidden;/)
  const foldLib = read('src/renderer/src/lib/user-prompt-fold.ts')
  assert.match(foldLib, /export const USER_PROMPT_FOLD_LINES = 16/)
  assert.match(foldLib, /contentHeight > cap \+ 1/)
  const fold = extractBlock(globalCss, '.user-msg__fold {')
  assert.match(fold, /min-height: var\(--ctl-xs\);/)
  assert.doesNotMatch(fold, /background: var\(--accent/)
  const messageSource = read('src/renderer/src/components/MessageItem.tsx')
  assert.match(messageSource, /className="user-msg__body"/)
  assert.match(messageSource, /className="user-msg__fold"/)
  assert.match(messageSource, /'--user-msg-fold-lines': String\(USER_PROMPT_FOLD_LINES\)/)
  assert.match(messageSource, /aria-expanded=\{promptOpen\}/)
  assert.match(messageSource, /readMessageOpen\(threadKey, item\.id\)/)
  assert.match(messageSource, /writeMessageOpen\(threadKey, item\.id, next \? true : undefined\)/)
  assert.match(messageSource, /t\(promptOpen \? 'Show less' : 'Show more'\)/)
  // One shared observer serves every prompt's fold measurement (a per-prompt
  // ResizeObserver multiplied with the conversation's rows).
  assert.match(messageSource, /sharedPromptResizeObserver = new ResizeObserver/)
  assert.match(messageSource, /const stopResize = observePromptResize\(\[text, body\], measure\)/)

  // A picture the reader sent is drawn as the picture, in a bounded thumbnail.
  // A fixed mark standing in for it hid the one thing the bubble is for: what
  // was attached. One picture keeps its own shape inside the box; several are
  // square tiles.
  const strip = extractBlock(globalCss, '.user-msg__images {')
  assert.match(strip, /justify-content: flex-start;/)
  const tile = extractBlock(globalCss, '.user-msg__images .lightbox-trigger {')
  assert.match(tile, /width: 104px;/)
  assert.match(tile, /overflow: hidden;/)
  const single = extractBlock(globalCss, ".user-msg__images[data-count='1'] .lightbox-trigger {")
  assert.match(single, /max-width: 100%;/)
  assert.match(single, /max-height: 220px;/)
  const attached = extractBlock(globalCss, '.user-msg__images .lightbox-trigger img {')
  assert.match(attached, /object-fit: cover;/)
  const messageItem = read('src/renderer/src/components/MessageItem.tsx')
  assert.match(messageItem, /className="user-msg__images" data-count=\{item\.images\.length\}/)
  assert.doesNotMatch(messageItem, /^\s+compact$/m, 'the attachment must be drawn, not replaced by a mark')
  const lightbox = read('src/renderer/src/components/Lightbox.tsx')
  assert.doesNotMatch(lightbox, /lightbox-trigger--compact/, 'the compact attachment mark came back')
})

test('a prompt carries its own moment, and nothing repeats it above', () => {
  // The prompt row prints its clock (the dated clock for an older turn). A stamp
  // above the row printed the same moment a second time — two dates one above the
  // other for one message — so it is gone, and the row is the transcript's only
  // day marker.
  const globalCss = read('src/renderer/src/styles/global.css')
  assert.doesNotMatch(globalCss, /\.turn__stamp/, 'a turn stamp rule came back')
  const thread = read('src/renderer/src/components/Thread.tsx')
  assert.doesNotMatch(thread, /turn__stamp/, 'the transcript drew a stamp above the prompt again')
  assert.doesNotMatch(thread, /className="turn__stamp"/)

  const messageItem = read('src/renderer/src/components/MessageItem.tsx')
  assert.match(messageItem, /className="user-msg__time"/)
  assert.match(messageItem, /formatClock\(item\.timestamp, undefined, clockLanguage\)/)
})

test('a reply code block is Codex\'s lifted sheet with a floating toolbar', () => {
  const tokens = read('src/renderer/src/styles/tokens.css')
  assert.match(tokens, /--code-block-surface: #f9f9f9;/)
  assert.match(tokens, /--code-block-surface: #181818;/)

  const globalCss = read('src/renderer/src/styles/global.css')
  const block = extractBlock(globalCss, '.code-block {')
  assert.match(block, /position:\s*relative;/)
  assert.match(block, /background:\s*var\(--code-block-surface\);/)
  // No header bar in the layout: the language, preview and copy controls float
  // over the code and rest invisible until the block is hovered or focused.
  const bar = extractBlock(globalCss, '.code-block__bar {')
  assert.match(bar, /position:\s*absolute;/)
  assert.match(bar, /opacity:\s*0;/)
  assert.match(bar, /pointer-events:\s*none;/)
  assert.match(
    extractBlock(globalCss, '.code-block:hover > .code-block__bar,'),
    /opacity:\s*1;[\s\S]{0,80}?pointer-events:\s*auto;/
  )
  // Touch has no hover to reveal it, so the toolbar stays visible there.
  const touch = extractBlock(globalCss, '@media (hover: none), (pointer: coarse) {')
  assert.match(touch, /\.code-block__bar \{[\s\S]{0,140}?opacity:\s*1;[\s\S]{0,80}?pointer-events:\s*auto;/)

  const code = extractBlock(globalCss, '.code-block .shiki-host pre.shiki {')
  assert.match(code, /padding:\s*var\(--sp-4\) calc\(var\(--sp-7\) \+ var\(--sp-3\)\) var\(--sp-4\) var\(--sp-5\);/)
  assert.match(code, /background:\s*var\(--code-block-surface\) !important;/)

  // A long fence folds after twenty lines; the cap is on the code so the
  // floating toolbar stays anchored to the sheet, and the footer is the block's
  // only new row. A streaming fence is never folded (`Markdown.tsx`).
  const fold = extractBlock(globalCss, ".code-block[data-folded='true'] .shiki-host pre.shiki,")
  // The pre is border-box, so the cap carries its own vertical padding; twenty
  // lines stay whole instead of the twentieth being cut through its glyphs.
  assert.match(
    fold,
    /max-height:\s*calc\(var\(--leading-code-block\) \* var\(--code-block-fold-lines, 20\) \+ var\(--sp-4\) \* 2\);/
  )
  assert.match(fold, /overflow-x:\s*auto;/)
  assert.match(fold, /overflow-y:\s*hidden;/)
  const more = extractBlock(globalCss, '.code-block__more {')
  assert.match(more, /display:\s*block;/)
  assert.match(more, /width:\s*100%;/)
  assert.match(more, /min-height:\s*32px;/)
  assert.match(more, /border-top:\s*1px solid var\(--border-soft\);/)
  const markdownSource = read('src/renderer/src/components/Markdown.tsx')
  assert.match(markdownSource, /const isLiveAnswer = useContext\(LiveAnswerContext\)/)
  assert.match(markdownSource, /const settled = !isStreaming && !isLiveAnswer && !preview/)
  assert.match(markdownSource, /const lineCount = settled \? codeBlockLineCount\(code\) : 0/)
  assert.match(markdownSource, /const fold = lineCount > CODE_BLOCK_FOLD_LINES/)
  assert.match(markdownSource, /data-folded=\{folded \? 'true' : undefined\}/)
  assert.match(markdownSource, /aria-expanded=\{expanded\}/)
  assert.match(markdownSource, /CODE_BLOCK_FOLD_LINES/)
  assert.match(
    markdownSource,
    /t\('Show all \{count\} lines'\)\.replace\('\{count\}', String\(lineCount\)\)/
  )
  // A closed fence in a still-running answer stays open: the finished chunks
  // are told the answer is live, not only the tail.
  const streamingText = read('src/renderer/src/components/conversation/StreamingText.tsx')
  assert.match(streamingText, /bare live=\{revealing\}/)
})

test('an inline link is sentence ink with a dotted underline, not an icon', () => {
  const globalCss = read('src/renderer/src/styles/global.css')
  const link = extractBlock(globalCss, '.md a {')
  // Codex keeps the sentence's own ink and lets the underline be the
  // affordance; the accent returns on hover, and no outbound glyph decorates
  // the text.
  assert.match(link, /color:\s*inherit;/)
  assert.match(link, /text-decoration:\s*underline dotted/)
  assert.match(link, /text-underline-offset:\s*2px;/)
  assert.doesNotMatch(globalCss, /\.md-link__icon/, 'the outbound glyph is gone')
  assert.match(
    extractBlock(globalCss, '.md a:hover,'),
    /color:\s*var\(--accent-text\);[\s\S]{0,100}?text-decoration-style:\s*solid;/
  )
  // The backticked URL keeps the code chip and only underlines on hover.
  const urlChip = extractBlock(globalCss, '.md a.md-link--url {')
  assert.match(urlChip, /text-decoration:\s*none;/)
  assert.match(urlChip, /background:\s*var\(--surface-sunken\);/)
  const markdown = read('src/renderer/src/components/Markdown.tsx')
  assert.doesNotMatch(markdown, /Globe|md-link__icon/)
})

test('the project and conversation action menus run at their own densities', () => {
  const globalCss = read('src/renderer/src/styles/global.css')
  // The project menu hangs beside its row and keeps the view menu's 26px
  // density: seven actions at the generic 32px row covered 255px of the
  // sidebar. The conversation menu takes 30px because each row also carries a
  // shortcut letter or a submenu chevron at its right edge.
  const project = extractBlock(globalCss, '.popover.project-actions-menu .popover__item {')
  assert.match(project, /min-height:\s*26px;/)
  assert.match(project, /padding:\s*0 var\(--sp-2\);/)
  assert.match(project, /font-size:\s*var\(--text-xs\);/)
  const session = extractBlock(globalCss, '.popover.session-actions-menu .popover__item {')
  assert.match(session, /min-height:\s*30px;/)
  assert.match(session, /font-size:\s*var\(--text-small\);/)
  const dividers = extractBlock(globalCss, '.popover.project-actions-menu .popover__divider,')
  assert.match(dividers, /margin:\s*2px 0;/)
  // The generic row is untouched: one menu may not resize every popover. The
  // selector is anchored at the line start, because `.view-option-menu
  // .popover__item {` also ends in that substring and comes first in the file.
  const generic = extractBlock(globalCss, '\n.popover__item {')
  assert.match(generic, /min-height:\s*32px;/)
  assert.match(generic, /font-size:\s*var\(--text-body\);/)
  // The application menu is its own card: the generic 32px row made Help a
  // tall panel over the thread. Other popovers keep the generic density.
  const appMenu = extractBlock(globalCss, '.app-menu__popover .popover__item {')
  assert.match(appMenu, /min-height:\s*26px;/)
  assert.match(appMenu, /font-size:\s*var\(--text-small\);/)
  const menuBar = read('src/renderer/src/components/AppMenuBar.tsx')
  assert.match(menuBar, /width = 220/)
  assert.match(menuBar, /width=\{240\}/)
})

test('thread bottom clearance keeps response metadata clear of the floating scroll-jump button', () => {
  const globalCss = read('src/renderer/src/styles/global.css')
  const innerBlock = extractBlock(globalCss, '.thread__inner {')
  assert.match(innerBlock, /padding:\s*var\(--sp-6\)\s+var\(--sp-6\)\s+calc\(var\(--sp-8\)\s*\+\s*var\(--sp-3\)\);/)

  const jumpsBlock = extractBlock(globalCss, '.scroll-jumps {')
  assert.match(jumpsBlock, /bottom:\s*var\(--sp-3\);/)
  // Docked question rule must stay intact for tests/ask-dock.test.ts.
  assert.match(globalCss, /\.scroll-jumps \{\s*bottom:\s*calc\(var\(--sp-4\) \+ 52px\);/)
})

test('custom scrollbars suppress Windows native arrow glyphs without leaving scrollbar-width: thin overrides', () => {
  const tokensCss = read('src/renderer/src/styles/tokens.css')
  assert.match(
    tokensCss,
    /::-webkit-scrollbar-button\s*\{[\s\S]*?display:\s*none;[\s\S]*?width:\s*0;[\s\S]*?height:\s*0;/
  )
  assert.match(tokensCss, /::-webkit-scrollbar-corner\s*\{\s*background:\s*transparent;\s*\}/)

  // Chromium 121+ disables ::-webkit-scrollbar* whenever scrollbar-width: thin
  // or scrollbar-color is set, bringing back native Windows arrow buttons.
  const stylesDir = path.resolve(process.cwd(), 'src/renderer/src/styles')
  for (const file of listCssFiles(stylesDir)) {
    const text = readFileSync(file, 'utf8')
    const rel = path.relative(process.cwd(), file)
    assert.doesNotMatch(text, /scrollbar-width:\s*thin\b/, `${rel} must not set scrollbar-width: thin`)
    assert.doesNotMatch(text, /scrollbar-color\s*:/, `${rel} must not set scrollbar-color`)
  }
})

test('the scrollbar thumb is one soft token, a step under the border ramp', () => {
  const tokensCss = read('src/renderer/src/styles/tokens.css')
  // The reader asked for a lighter bar: 0.19 on the light canvas painted a grey
  // line down the reading surface. Both themes sit a step under their border
  // ramp, and a contrast pass (and forced colours) keep their own ink.
  assert.match(tokensCss, /--scrollbar-thumb: rgba\(15, 23, 42, 0\.1\);/)
  assert.match(tokensCss, /--scrollbar-thumb-hover: rgba\(15, 23, 42, 0\.17\);/)
  assert.match(tokensCss, /--scrollbar-thumb: rgba\(255, 255, 255, 0\.09\);/)
  assert.match(tokensCss, /--scrollbar-thumb: CanvasText;/)
  assert.match(
    tokensCss,
    /::-webkit-scrollbar-thumb \{\s*background: var\(--scrollbar-thumb\);[\s\S]{0,120}?background-clip: content-box;/
  )
  assert.match(tokensCss, /::-webkit-scrollbar-thumb:hover \{\s*background: var\(--scrollbar-thumb-hover\);/)

  // Every surface that draws its own bar paints the same token, never the
  // border ramp: one thumb vocabulary across the app.
  for (const [file, selector] of [
    ['src/renderer/src/styles/branch-menu.css', '.branch-menu__list'],
    ['src/renderer/src/styles/global.css', '.project-menu__list'],
    ['src/renderer/src/styles/global.css', ':root .composer-ask .modal'],
    ['src/renderer/src/styles/mermaid.css', '.mermaid-diagram__viewport']
  ] as const) {
    const block = read(file).split(`${selector}::-webkit-scrollbar-thumb`)[1]?.slice(0, 160) ?? ''
    assert.match(block, /background: var\(--scrollbar-thumb\);/, `${file} does not use the shared thumb token for ${selector}`)
  }
  for (const file of listCssFiles(path.resolve(process.cwd(), 'src/renderer/src/styles'))) {
    const text = readFileSync(file, 'utf8')
    for (const block of text.split('::-webkit-scrollbar-thumb').slice(1)) {
      assert.doesNotMatch(block.slice(0, 200), /background: var\(--border-strong\);/,
        `${path.relative(process.cwd(), file)} paints a scrollbar thumb with the border ramp`)
    }
  }
})

/**
 * A compact tool row is a line of work, not a disclosure widget: its reading
 * starts with the glyph, and the whole row (and its target) opens the details.
 * The leading caret made every row begin one 13px mark to the right of the
 * thing it was about.
 */
test('a compact tool row starts with its glyph, not a disclosure caret', () => {
  const tool = read('src/renderer/src/components/ToolCard.tsx')
  const toggle = /className="tool-link__toggle"[\s\S]*?<\/button>/.exec(tool)?.[0] ?? ''
  assert.ok(toggle, 'the compact tool row lost its toggle button')
  assert.doesNotMatch(toggle, /ChevronRight|className="caret"/, 'a compact tool row still starts with a caret')
  assert.match(toggle, /<span className="tool-link__icon">/, 'the row must start with its own glyph')
})

test('compact non-file tool rows keep one Tab stop with aria-expanded, preserve failed filenames, and hide status icons from SR', () => {
  const tool = read('src/renderer/src/components/ToolCard.tsx')
  const css = read('src/renderer/src/styles/conversation-stream.css')

  assert.match(tool, /const hasFileTargetButton = Boolean\([\s\S]{0,120}?viewedFile && state !== 'error'/)
  assert.match(tool, /!hasFileTargetButton && targetText \? \([\s\S]{0,160}?<span[\s\S]{0,80}?className="tool-link__target"/)
  assert.match(tool, /failurePreview && viewedFile && linkText && failurePreview !== linkText\s*\?\s*`\$\{linkText\} · \$\{failurePreview\}`/)
  assert.match(tool, /<StateIcon size=\{13\} aria-hidden="true"/)
  assert.match(css, /\.tool-link__toggle\s*\{[\s\S]{0,200}?flex:\s*0 1 auto;/)
})

/**
 * The verb, the command and the glyph are one line of work. Centre-aligning
 * the two text boxes left the mono box's baseline about 1.7px below the UI
 * box's, so the command name hung under the words that introduce it; and the
 * 24px control kept the baseline group at its top while the glyph centred in
 * the full height, so the glyph sat low against the text.
 * (`output/audit/check-command-baseline.mjs` measures both.)
 */
test('a command row puts its verb, its command and its glyph on one line', () => {
  const css = read('src/renderer/src/styles/conversation-stream.css')
  // Anchored to the start of a line: a hover rule ends in `.tool-link__target {`
  // too, and it is the base rule that carries these declarations.
  const toggle = /^\.tool-link__toggle \{[\s\S]{0,1200}?\}/m.exec(css)?.[0] ?? ''
  const verb = /^\.tool-link__verb \{[\s\S]{0,400}?\}/m.exec(css)?.[0] ?? ''
  const target = /^\.tool-link__target \{[\s\S]{0,700}?\}/m.exec(css)?.[0] ?? ''
  assert.match(verb, /align-self:\s*baseline;/, 'the verb left the row baseline')
  assert.match(
    target,
    /align-self:\s*baseline;/,
    'the command is centre-aligned again and hangs below its verb'
  )
  assert.match(
    toggle,
    /padding-block:\s*max\(0px, calc\(\(var\(--ctl-xs\) - var\(--leading-small\)\) \/ 2\)\);/,
    'the control no longer centres its line, so the glyph sits low against the text'
  )
})

/**
 * The run summary's arrow and state glyph against the text it introduces.
 *
 * A box-centred SVG aligns to the flex line's middle; CJK ink draws a little
 * above that middle, so the arrow read low beside 用时. Both marks now take the
 * same font-relative shift, and the open state turns the shifted arrow instead
 * of replacing the transform with a bare rotation.
 */
test('the run summary puts its arrow on the text’s optical centre', () => {
  const streamCss = read('src/renderer/src/styles/conversation-stream.css')
  assert.match(
    extractBlock(streamCss, '.run-outcome__chevron {'),
    /transform:\s*translateY\(-0\.06em\);/,
    'the chevron no longer follows the text’s optical centre'
  )
  assert.match(
    extractBlock(streamCss, '.run-outcome > svg:not(.run-outcome__chevron) {'),
    /transform:\s*translateY\(-0\.06em\);/,
    'the state glyph and the chevron drifted apart'
  )
  assert.match(
    extractBlock(streamCss, ".run-outcome[data-open='true'] .run-outcome__chevron {"),
    /transform:\s*translateY\(-0\.06em\)\s*rotate\(90deg\);/,
    'opening the process reset the optical shift'
  )
})

/** Top-level `@media` blocks with their full query prelude (outermost only). */
function extractTopLevelMediaBlocks(css: string): Array<{ query: string; body: string }> {
  const out: Array<{ query: string; body: string }> = []
  const pattern = /@media\s*([^{]+)\{/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(css)) !== null) {
    const open = css.indexOf('{', match.index)
    let depth = 0
    for (let i = open; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1
      else if (css[i] === '}') {
        depth -= 1
        if (depth === 0) {
          out.push({ query: (match[1] ?? '').trim(), body: css.slice(open + 1, i) })
          pattern.lastIndex = i + 1
          break
        }
      }
    }
  }
  return out
}

test('message hover actions stay hidden at rest even on a touchscreen laptop', () => {
  const globalCss = read('src/renderer/src/styles/global.css')
  const streamCss = read('src/renderer/src/styles/conversation-stream.css')

  // Prompt row: hidden at rest, revealed by hovering the message or keyboard focus.
  const promptActions = extractBlock(globalCss, '.user-msg__actions {')
  assert.match(promptActions, /opacity:\s*0;/)
  assert.match(promptActions, /pointer-events:\s*none;/)
  assert.match(
    extractBlock(globalCss, '.user-msg__content:hover .user-msg__actions,'),
    /opacity:\s*1;\s*pointer-events:\s*auto;/
  )

  // Reply copy and fork controls share the same hover-only rule.
  const replyActions = extractBlock(streamCss, '.assistant__copy,\n.assistant__fork {')
  assert.match(replyActions, /opacity:\s*0;/)
  assert.match(
    extractBlock(streamCss, '.turn:hover .assistant__copy,'),
    /opacity:\s*1;/
  )

  // A touchscreen laptop reports `(any-pointer: coarse)` alongside
  // `(pointer: fine)` and `(hover: hover)`. An override keyed on `any-pointer`
  // therefore pins the buttons open for mouse users, which is the bug this
  // guards against. Touch-only fallbacks key on `(hover: none), (pointer: coarse)`.
  for (const [label, css, selectorPattern] of [
    ['prompt actions', globalCss, /\.user-msg__actions\b/],
    ['reply actions', streamCss, /\.assistant__(?:copy|fork)\b/]
  ] as const) {
    let touchFallbacks = 0
    for (const { query, body } of extractTopLevelMediaBlocks(css)) {
      const prelude = query.toLowerCase()
      // Check each rule inside the media block; nested selector text stays flat here.
      const rules = body.match(/([^{}]+)\{([^{}]*)\}/g) ?? []
      for (const rule of rules) {
        const openIdx = rule.indexOf('{')
        const selector = rule.slice(0, openIdx).trim()
        const declarations = rule.slice(openIdx + 1)
        if (!selectorPattern.test(selector)) continue
        if (!/opacity:\s*1\b/.test(declarations) && !/pointer-events:\s*auto/.test(declarations)) continue
        assert.ok(
          !prelude.includes('any-pointer'),
          `${label} must not be forced visible by media query "${query}" (matches hybrid touchscreen laptops)`
        )
        assert.ok(
          prelude.includes('(hover: none)') && prelude.includes('(pointer: coarse)'),
          `${label} visibility override must be scoped to touch-only pointers, got "${query}"`
        )
        touchFallbacks += 1
      }
    }
    assert.ok(touchFallbacks > 0, `${label} lost its touch-only visibility fallback`)
  }
})
