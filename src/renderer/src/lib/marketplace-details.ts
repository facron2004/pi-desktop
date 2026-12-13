/**
 * The details sheet's reading of what npm publishes.
 *
 * The shell keeps the fact rows, but three readings have to be made safe before
 * they can be painted:
 *
 * - A README is written for npmjs.com, not for this window: it opens with
 *   badges (images), may carry raw HTML and relative images, and can be tens of
 *   thousands of characters. The sheet draws a bounded text preview; pictures
 *   are dropped because the renderer's policy only admits the app's own images
 *   and GitHub avatars, so a README image would paint as a broken frame.
 * - Keywords arrive with npm's discovery words (`pi-package`, `pi`, …) mixed in
 *   with the package's own; those name every package in the catalog and are not
 *   a fact about this one.
 * - `pi.skills` and `pi.extensions` are paths (`./skills/research`). A card of
 *   chips needs names, not paths.
 */

/** Words every Pi package carries, so they say nothing about one package. */
const GENERIC_KEYWORDS = new Set([
  'pi',
  'pi-package',
  'pi-packages',
  'pi-coding-agent',
  'pi-extension',
  'pi-extensions',
  'pi-skill',
  'pi-skills',
  'pi-plugin',
  'pi-plugins'
])

/** Keywords worth showing, deduplicated case-insensitively. */
export function detailKeywords(keywords: readonly string[], limit = 10): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const keyword of keywords) {
    const value = keyword.trim()
    const key = value.toLowerCase()
    if (!value || GENERIC_KEYWORDS.has(key) || seen.has(key)) continue
    seen.add(key)
    result.push(value)
    if (result.length >= limit) break
  }
  return result
}

/** The names inside a manifest's path list, for the sheet's "what's inside". */
export function insideNames(entries: readonly string[], limit = 8): string[] {
  const names: string[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    const cleaned = entry.trim().replace(/[/\\]+$/, '')
    if (!cleaned) continue
    const segments = cleaned.split(/[/\\]/).filter((segment) => segment && segment !== '.')
    const name = segments[segments.length - 1]
    if (!name || seen.has(name)) continue
    seen.add(name)
    names.push(name)
    if (names.length >= limit) break
  }
  return names
}

/** Run a cleaner over the parts of a line that are not inline code. */
function outsideInlineCode(line: string, clean: (segment: string) => string): string {
  return line
    .split(/(`+[^`]*`+)/)
    .map((segment, index) => (index % 2 === 1 ? segment : clean(segment)))
    .join('')
}

/**
 * Strip the pictures and layout HTML from one line outside a code block.
 *
 * A README commonly opens with `<p align="center">` or `<h1 align="center">`
 * markup around its title; the tags are layout, but the words inside them are
 * the README. They are removed with their text kept, while an autolink
 * (`<https://…>`) and an inline code sample stay as written.
 */
function cleanOutsideFence(line: string): string {
  return outsideInlineCode(line, (segment) => {
    let text = segment
    // A linked badge is an image wrapped in a link; drop the pair whole, then
    // the standalone images that remain.
    text = text.replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, '')
    text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    // Reference-style images (`![demo][shot]`) carry the URL in a definition
    // line elsewhere; the picture goes, the definition is inert.
    text = text.replace(/!\[[^\]]*\]\[[^\]]*\]/g, '')
    // A shortcut reference image (`![demo]`) is the last spelling; a leftover
    // image would paint as a broken frame and, in the reader's lightbox, as a
    // focus stop around nothing.
    text = text.replace(/!\[[^\]]*\]/g, '')
    text = text.replace(/<img\b[^>]*>/gi, '')
    text = text.replace(/<a\b[^>]*>\s*<\/a>/gi, '')
    // Any other tag is layout: remove the tag, keep whatever it wrapped.
    text = text.replace(/<(?!https?:\/\/|mailto:|ftp:\/\/)[a-zA-Z/!?][^>]*>/g, ' ')
    return text.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+$/g, '')
  })
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/

/**
 * A README with its pictures and badge rows gone.
 *
 * The scan is fence-aware: a code block's lines are what the author typed, so a
 * table's delimiter row, a horizontal rule, an image written as an example and
 * a blank line inside the fence all survive. Outside one, comments (which may
 * span lines), `<picture>` blocks and empty markup are removed, and runs of
 * blank lines collapse to one.
 */
function stripReadmeNoise(readme: string): string {
  const lines = readme.replace(/\r\n?/g, '\n').split('\n')
  const output: string[] = []
  let fence: { char: string; length: number } | null = null
  let comment = false
  let picture = false
  let lastBlank = false

  for (const raw of lines) {
    if (fence) {
      const close = FENCE.exec(raw)
      if (
        close &&
        close[1][0] === fence.char &&
        close[1].length >= fence.length &&
        close[2].trim() === ''
      ) {
        fence = null
      }
      output.push(raw)
      lastBlank = false
      continue
    }
    const open = FENCE.exec(raw)
    if (open && !comment && !picture) {
      fence = { char: open[1][0], length: open[1].length }
      output.push(raw)
      lastBlank = false
      continue
    }

    let line = raw
    if (picture) {
      const end = line.indexOf('</picture>')
      if (end < 0) continue
      line = line.slice(end + '</picture>'.length)
      picture = false
    }
    if (comment) {
      const end = line.indexOf('-->')
      if (end < 0) continue
      line = line.slice(end + 3)
      comment = false
    }
    line = line.replace(/<!--[\s\S]*?-->/g, '')
    const commentStart = line.indexOf('<!--')
    if (commentStart >= 0) {
      line = line.slice(0, commentStart)
      comment = true
    }
    const pictureStart = line.search(/<picture\b/i)
    if (pictureStart >= 0) {
      const closes = /<\/picture>/i.test(line.slice(pictureStart))
      if (!closes) picture = true
      line = line
        .slice(0, pictureStart)
        .replace(/<picture\b[^>]*>[\s\S]*?<\/picture>/gi, '')
    } else {
      line = line.replace(/<picture\b[^>]*>[\s\S]*?<\/picture>/gi, '')
    }
    line = cleanOutsideFence(line)

    if (!line.trim()) {
      // One blank line where a strip of badges used to be, and no run of them.
      if (!lastBlank) output.push('')
      lastBlank = true
      continue
    }
    output.push(line)
    lastBlank = false
  }
  return output.join('\n').trim()
}

/** The fence a text ends inside, so a preview cut does not leave it open. */
function openFenceMarker(text: string): string | null {
  let marker: string | null = null
  for (const line of text.split('\n')) {
    const match = FENCE.exec(line)
    if (!match) continue
    if (!marker) {
      marker = match[1]
      continue
    }
    if (
      match[1][0] === marker[0] &&
      match[1].length >= marker.length &&
      match[2].trim() === ''
    ) {
      marker = null
    }
  }
  return marker
}

export interface ReadmeExcerpt {
  text: string
  /** True when the README continues past the preview. */
  truncated: boolean
}

/**
 * A bounded, image-free preview of a README.
 *
 * The cut lands on a line boundary so a paragraph is not sliced mid-sentence
 * where the text stops; the sheet offers the full README on npm for the rest.
 */
export function readmeExcerpt(readme: string, limit = 2400): ReadmeExcerpt {
  const clean = stripReadmeNoise(readme)
  if (clean.length <= limit) return { text: clean, truncated: false }
  const boundary = clean.lastIndexOf('\n', limit)
  const cut = boundary > limit * 0.6 ? boundary : limit
  const text = clean.slice(0, cut).replace(/\n+$/, '').trimEnd()
  // A cut that lands inside a code block would leave its fence open and make
  // the rest of the preview read as code; close the block the author opened.
  const marker = openFenceMarker(text)
  return { text: marker ? `${text}\n${marker}` : text, truncated: true }
}
