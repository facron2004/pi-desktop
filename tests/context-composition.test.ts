import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

/**
 * The context bar is one bar, and its filled part is split into the category
 * colours.
 *
 * It used to be a single accent-coloured fill while the three legend rows below
 * it (system prompt, tool definitions, conversation messages) carried colours
 * that appeared nowhere else. A second composition strip was tried and retired:
 * it repeated the same reading under itself. The fill itself now carries the
 * split — one segment per category, in proportion to the category's tokens —
 * and the track behind it is the rest of the window.
 */
test('the filled part of the bar is one segment per category row', () => {
  const panel = read('src/renderer/src/components/ContextPanel.tsx')
  // One bar, and no second composition strip.
  assert.match(panel, /className="ctx__bar"/)
  assert.doesNotMatch(panel, /ctx__composition|ctx__bars/, 'the retired second bar is back')
  // The fill keeps the window reading as its width, and takes its rows from
  // the same shares the legend explains.
  assert.ok(
    panel.includes('style={{ width: `${clamped}%` }}'),
    'the fill no longer measures the reading against the window'
  )
  assert.match(panel, /contextShares\(breakdown, current\.tokens\)/, 'the split ignores the reading it fills')
  assert.match(
    panel,
    /shares\.map\(\(\{ kind, share \}\) => \([\s\S]{0,240}data-kind=\{kind\}[\s\S]{0,120}flexGrow: share \/ painted/,
    'a segment does not carry its category and its normalised part of the fill'
  )
  // A split that stops short of the reading is not painted as categories at
  // all: the fill keeps its own accent ink rather than claiming an unknown
  // remainder is one of the rows.
  assert.match(panel, /const split = painted >= 0\.995/, 'a short split is still painted as categories')
  assert.match(panel, /\{split\s*\?\s*shares\.map\(/, 'the fill draws segments even when the split stops short')
  assert.doesNotMatch(panel, /ctx__segment--rest|unpainted/, 'the retired remainder segment is back')
  // The bar is decoration: the legend below states the values in words.
  assert.match(panel, /className="ctx__bar" aria-hidden="true"/)
})

test('a segment and the legend row it explains wear the same token', () => {
  const css = read('src/renderer/src/styles/global.css')
  const tokens = read('src/renderer/src/styles/tokens.css')
  for (const [kind, token] of [
    ['system', '--ctx-system'],
    ['tools', '--ctx-tools'],
    ['messages', '--ctx-messages'],
    // The ring card's buckets reuse the three group tokens where the names
    // match, and only Memory files, Skills and MCP tools get a mark of their
    // own — one name, one colour on both surfaces.
    ['systemPrompt', '--ctx-system'],
    ['systemTools', '--ctx-tools'],
    ['memory', '--ctx-memory'],
    ['skills', '--ctx-skills'],
    ['mcpTools', '--ctx-mcp']
  ] as const) {
    assert.match(
      css,
      new RegExp(`\\.ctx__segment\\[data-kind='${kind}'\\][^{}]*\\{[^}]*background: var\\(${token}\\);`),
      `the ${kind} segment does not wear ${token}`
    )
    // The base swatch carries the system token; the other kinds override it by
    // their own kind, exactly as the segments do.
    if (kind !== 'system' && kind !== 'systemPrompt') {
      assert.match(
        css,
        new RegExp(`\\.ctx__swatch\\[data-kind='${kind}'\\][^{}]*\\{[^}]*background: var\\(${token}\\);`),
        `the ${kind} swatch does not wear ${token}`
      )
    }
    assert.match(tokens, new RegExp(`${token}: #[0-9a-f]{6};`), `${token} is not defined`)
    assert.match(
      tokens.slice(tokens.indexOf(":root[data-theme='light']")),
      new RegExp(`${token}: #[0-9a-f]{6};`),
      `${token} keeps its dark mid-tone in the light theme`
    )
  }
  // Free space is not a category: its swatch is an outline, not a fill.
  assert.match(css, /\.ctx__swatch\[data-kind='free'\] \{[^}]*background: transparent;/)
  // No literal swatch colour may come back: the bar would then drift from the
  // legend the next time one of them is retuned.
  assert.doesNotMatch(css, /\.ctx__swatch \{[^}]*#[0-9a-f]{3,6}/i, 'a swatch hard-codes its colour again')
})

test('the fill clips its segments and the track stays the window', () => {
  const css = read('src/renderer/src/styles/global.css')
  // The track is the window; the fill is the reading, rounded and clipped so
  // the segments follow its ends.
  assert.match(
    css,
    /\.ctx__bar \{[\s\S]{0,160}?height: 5px;[\s\S]{0,160}?border-radius: var\(--r-xs\);[\s\S]{0,80}?background: var\(--bg-active\);[\s\S]{0,60}?overflow: hidden;/
  )
  assert.match(
    css,
    /\.ctx__fill \{[\s\S]{0,180}?display: flex;[\s\S]{0,240}?overflow: hidden;[\s\S]{0,120}?transition: width var\(--dur-base\) var\(--ease\);/
  )
  // The segments are weighted by their token counts and share the fill, so
  // rounding can never leave a gap of fill ink between two categories.
  assert.match(
    css,
    /\.ctx__segment \{[\s\S]{0,200}?flex-basis: 0;[\s\S]{0,120}?flex-shrink: 1;/,
    'the segments are not weighted by their token counts'
  )
  // A short split leaves the fill without segments, so its own accent ink is
  // what the remainder shows; a separate remainder colour must not come back.
  assert.doesNotMatch(css, /\.ctx__segment--rest/, 'the retired remainder segment is back')
})

test('the ring card is one flat list of semantic buckets over the same measurement', () => {
  const card = read('src/renderer/src/components/ContextCard.tsx')
  assert.match(card, /const trusted = stats\?\.scaled \? stats : undefined/)
  assert.match(card, /contextCardRows\(trusted\)/)
  // The card is the top of the list only; the page owns the entry/resource
  // detail. Nothing below Free space may grow back into the popover.
  assert.doesNotMatch(card, /ctx-card__resources|ctx-card__section|ctx-card__foot/)
  // A reading the card cannot measure paints no fill at all.
  assert.doesNotMatch(card, /rows\.length\s*\?\s*100/, 'a null reading still paints a full bar')
  assert.match(card, /contextShareLabel\(row\.tokens, denominator\)/)
  assert.match(card, /t\('Free space'\)/)
  assert.match(card, /compactTokens/)
  // The card divides by the window, so the rows and Free space add up to 100%.
  assert.match(card, /window !== null && window > 0\s*\?\s*window\s*:\s*trusted\?\.denominator/)

  const lib = read('src/renderer/src/lib/context-card.ts')
  assert.match(lib, /toolGuide: 'systemPrompt'/)
  assert.match(lib, /project_context: 'memory'/)
  assert.match(lib, /mcpDefinition: 'mcpTools'/)
  assert.doesNotMatch(lib, /contextResourceGroup|<project_instructions|<available_skills>/)

  // The retired two-level group list has no rules left in the page stylesheet.
  const panel = read('src/renderer/src/components/ContextPanel.tsx')
  assert.doesNotMatch(panel, /fineBreakdown|ctx__breakdown--fine|FineBreakdown/)
  const css = read('src/renderer/src/styles/global.css')
  assert.doesNotMatch(css, /\.ctx__breakdown--fine|\.ctx__group|\.ctx__breakdown-row--child/)
  // The remaining row is still two readings on one line for the full page.
  assert.match(css, /\.ctx__remaining \{[\s\S]{0,200}?display: flex;[\s\S]{0,200}?justify-content: space-between;/)
  const usage = read('src/renderer/src/styles/usage-bar.css')
  assert.match(
    usage,
    /\.ctx-card__row \{[\s\S]{0,200}?grid-template-columns: 10px minmax\(0, 1fr\) auto 3\.6em;/
  )
  assert.doesNotMatch(usage, /\.ctx-card__section|\.ctx-card__foot|\.ctx-card__resources/)
  // The panel takes focus for the keyboard; a ring around the whole reading
  // would read as a control.
  assert.match(usage, /\.context-popover:focus \{\s*outline: none;/)
})

test('the usage bar ring opens the card', () => {
  const ring = read('src/renderer/src/components/ContextRing.tsx')
  assert.match(ring, /<Popover/)
  assert.match(ring, /<ContextCard/)
  assert.match(ring, /snapshot={snapshot}/)
  // The ring is a dialog trigger and the card's rows are Tab-reachable: the
  // panel is focused when it opens, and the trigger names it.
  assert.match(ring, /aria-haspopup="dialog"/)
  assert.match(ring, /aria-controls=\{open \? panelId : undefined\}/)
  assert.match(ring, /focusPanel/)
  assert.match(ring, /panelRole="dialog"/)
  assert.match(ring, /panelLabel=\{t\('Context'\)\}/)
  assert.ok(ring.includes("key={resolvedKey ?? ''}"), 'a session switch keeps the old snapshot')
  const popover = read('src/renderer/src/components/Popover.tsx')
  assert.match(popover, /panelId\?: string/)
  assert.match(popover, /id=\{panelId\}/)
  assert.match(popover, /role=\{panelRole\}/)
  const card = read('src/renderer/src/components/ContextCard.tsx')
  assert.match(card, /role="status"/)
  assert.match(card, /Could not read session context/)
})

/**
 * One class name, one owner.
 *
 * The Session context page used to name its tile group `.ctx-card` too, and
 * that page's stylesheet is a lazy chunk: visiting the page once put
 * `.ctx-card__head { align-items: center; font-size: var(--text-2xs) }` in the
 * document, so from then until the next window reload the ring's popover drew
 * a centred head and a smaller eyebrow — the card read as a different card.
 * Neither file looks wrong on its own, which is why the owner is checked
 * across the bundle instead of inside one stylesheet. The page's tiles are
 * `.ctx-used__*`; the ring's rows stay the only `ctx-card` surface.
 */
test('the ring card is the only surface that names ctx-card classes', () => {
  const root = path.resolve(process.cwd(), 'src/renderer/src')
  const owners = new Set(['components/ContextCard.tsx', 'styles/usage-bar.css'])
  const offenders: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry)
      if (statSync(full).isDirectory()) {
        walk(full)
        continue
      }
      if (!/\.(css|tsx?)$/.test(entry)) continue
      const relative = path.relative(root, full).split(path.sep).join('/')
      if (owners.has(relative)) continue
      // `.ctx-card`, `.ctx-cards`, `.ctx-card__head` — every spelling of the
      // prefix belongs to that one card.
      if (/\.ctx-card/.test(readFileSync(full, 'utf8'))) offenders.push(relative)
    }
  }
  walk(root)
  assert.deepEqual(offenders, [], 'a second surface styles the ring card\'s classes')
})

test('the light theme deepens the marks until they clear the track', () => {
  const tokens = read('src/renderer/src/styles/tokens.css')
  const light = tokens.slice(tokens.indexOf(":root[data-theme='light']"))
  // The dark theme's mid-tones measured 1.1–1.7:1 on a light track — the first
  // part of the fill merged into the unfilled window. The light block must
  // override all three, and the bar and the swatches keep reading the tokens.
  for (const token of ['--ctx-system', '--ctx-tools', '--ctx-messages']) {
    assert.match(light, new RegExp(`${token}: #[0-9a-f]{6};`), `${token} keeps its dark mid-tone in the light theme`)
  }
})
