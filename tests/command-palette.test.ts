import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

/**
 * The `/` list is a list of commands, not a catalogue. A name and the sentence
 * that explains it belong on one line; the source badge that closed every row
 * said the same thing on every row ("应用", "技能") and read as furniture.
 */
test('the command list carries no source badge', () => {
  const palette = read('src/renderer/src/components/CommandPalette.tsx')
  const css = read('src/renderer/src/styles/global.css')
  assert.doesNotMatch(palette, /palette__badge/, 'a row still ends with a source badge')
  assert.doesNotMatch(palette, /COMMAND_SOURCE/, 'the palette still reads the source table for a badge')
  // The stylesheet keeps no rules for an element that no longer exists.
  assert.doesNotMatch(css, /\.palette__badge/, 'the badge styles are still in the stylesheet')
})

test('a description follows its name on the same line', () => {
  const css = read('src/renderer/src/styles/global.css')
  // No reserved name column: the description starts where the name ends.
  const nameBlock = /\.palette__name:not\(:only-child\) \{([^}]*)\}/.exec(css)
  assert.ok(nameBlock, 'the shared name column rule is gone')
  assert.doesNotMatch(nameBlock[1], /min-width:/, 'the name still reserves a column for the description')
  assert.match(nameBlock[1], /max-width:/, 'a very long name can now push the description out of the row')
  // The pair is one baseline, with the row's small gap between them.
  const textBlock = /\.palette__text \{([^}]*)\}/.exec(css)
  assert.ok(textBlock, 'the row text container rule is gone')
  assert.match(textBlock[1], /align-items: baseline/, 'name and description are not on one baseline')
  assert.match(textBlock[1], /gap: var\(--sp-3\)/, 'the description is not a small step after the name')
  assert.match(textBlock[1], /min-width: 0/, 'the pair cannot shrink inside the row')
})

/**
 * A skill row is the skill's name, nothing in front of it: the namespace Pi puts
 * on the command is for expansion, and a level word (`技能 /`) repeated down the
 * column is a second name, not a label.
 */
test('a row prints the command’s own name, with nothing in front of it', () => {
  const palette = read('src/renderer/src/components/CommandPalette.tsx')
  const css = read('src/renderer/src/styles/global.css')
  assert.match(palette, /commandDisplayName/, 'the palette does not read the command name')
  assert.doesNotMatch(palette, /palette__level/, 'a row still prints a level prefix')
  assert.doesNotMatch(css, /\.palette__level/, 'the level prefix styles are still in the stylesheet')
  // The name is the label's own name, never Pi's `source:name` composition.
  const name = /const name =\s*([\s\S]*?)\n\s{12}const tooltip/.exec(palette)
  assert.ok(name, 'the row name expression is gone')
  assert.match(name[1], /appCommandName|commandDisplayName/, 'the row name is not built from the display name')
})

/**
 * Arrows walk the list; the list is the only thing that scrolls. A row used to
 * land flush on the edge, and `scrollIntoView` dragged the card with it.
 */
test('the arrows scroll the list, not the card around it', () => {
  const palette = read('src/renderer/src/components/CommandPalette.tsx')
  const composer = read('src/renderer/src/components/Composer.tsx')
  assert.doesNotMatch(palette, /\.scrollIntoView\(/, 'the palette still calls scrollIntoView')
  assert.match(palette, /revealRow/, 'the palette does not use the list-local reveal')
  assert.doesNotMatch(composer, /\.scrollIntoView\(\{ block: 'nearest' \}\)/, 'the @ list still calls scrollIntoView')
  assert.match(composer, /revealRow/, 'the @ list does not use the list-local reveal')
})

/**
 * The row's icon is a glyph, not a tile: no source tint behind it and no change
 * of its own while the row is highlighted. A coloured square inside a
 * highlighted row read as a second, selected control.
 */
test('the row icon carries no tile and no state of its own', () => {
  const css = read('src/renderer/src/styles/global.css')
  const iconBlock = /\.palette__icon \{([^}]*)\}/.exec(css)
  assert.ok(iconBlock, 'the palette icon rule is gone')
  assert.match(iconBlock[1], /background: none/, 'the icon still paints a tile')
  assert.doesNotMatch(iconBlock[1], /border-radius/, 'the icon still draws a rounded tile')
  assert.doesNotMatch(css, /\.palette__icon\[data-source=/, 'a source still tints the icon')
  assert.doesNotMatch(
    css,
    /\.palette__item\[data-active='true'\]\s+\.palette__icon/,
    'the highlighted row still restyles its icon'
  )
})
